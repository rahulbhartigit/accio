import { config } from '../../common/config.js';
import { db, withTransaction } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import { REDIS_KEYS, isRiderOnline } from '../locations/service.js';
import { notifyCommitted, stageEvent } from '../tracking/outbox.js';

// The watchdog first observes a missing heartbeat, then grants a full
// reconnect window even after a complete Redis restart.
export async function checkAssignment(orderId: string) {
  const outcome = await withTransaction(async tx => {
    const { rows } = await tx.query<{ assigned_rider_id: string; status: 'READY' | 'PICKED_UP'; due: boolean }>(
      `SELECT assigned_rider_id,status,offline_since <= clock_timestamp()-make_interval(secs=>$2) AS due
       FROM orders WHERE id=$1 AND assigned_rider_id IS NOT NULL AND status IN ('READY','PICKED_UP')
       FOR UPDATE`, [orderId, config.RIDER_DROPOUT_GRACE_SECONDS]);
    const order = rows[0];
    if (!order) return;
    const rider = order.assigned_rider_id;
    if (order.due) await tx.query('SELECT id FROM riders WHERE id=$1 FOR UPDATE', [rider]);
    const online = await isRiderOnline(rider);
    await tx.query(`UPDATE orders SET watchdog_checked_at=clock_timestamp(),
      offline_since=CASE WHEN $2 THEN NULL ELSE COALESCE(offline_since,clock_timestamp()) END
      WHERE id=$1`, [orderId,online]);
    if (online || !order.due) return;
    if (order.status === 'PICKED_UP') {
      const alert = await tx.query(`INSERT INTO delivery_alerts(order_id,rider_id)
        VALUES($1,$2) ON CONFLICT DO NOTHING`,[orderId,rider]);
      if (!alert.rowCount) return;
      await tx.query('UPDATE orders SET version=version+1, updated_at=now() WHERE id=$1', [orderId]);
      await stageEvent(tx, orderId, 'status', {
        status: 'PICKED_UP', from_status: 'PICKED_UP', dispatch_state: 'ASSIGNED',
        rider_id: rider, reason: 'RIDER_OFFLINE_AFTER_PICKUP', support_alert: true,
      });
      return { rider, action: 'ALERTED' as const };
    }
    const retired = await tx.query<{id: string}>(`UPDATE offers SET status='REASSIGNED'
      WHERE order_id=$1 AND rider_id=$2 AND status='ACCEPTED' RETURNING id`,[orderId,rider]);
    if (!retired.rowCount) return;
    await tx.query('UPDATE riders SET active_load=active_load-1 WHERE id=$1',[rider]);
    await tx.query(`UPDATE orders SET assigned_rider_id=NULL, assigned_at=NULL, eta_minutes=NULL,
      dispatch_state='SEARCHING', next_dispatch_at=NULL, offline_since=NULL, watchdog_checked_at=NULL,
      version=version+1,updated_at=now() WHERE id=$1`,[orderId]);
    await stageEvent(tx, orderId, 'offer', { offer_id: retired.rows[0]!.id, rider_id: rider, status: 'REASSIGNED' });
    await stageEvent(tx, orderId, 'status', {
      status: 'READY', from_status: 'READY', dispatch_state: 'SEARCHING',
      rider_id: null, eta_minutes: null, reason: 'RIDER_OFFLINE_BEFORE_PICKUP',
    });
    return { rider, action: 'REASSIGNED' as const };
  });
  if (outcome) {
    if (outcome.action === 'REASSIGNED') {
      await redis.multi().srem(REDIS_KEYS.riderActiveOrders(outcome.rider), orderId)
        .del(REDIS_KEYS.orderEtaState(orderId)).exec().catch(() => undefined);
    }
    await notifyCommitted(orderId);
  }
  return outcome?.action;
}

export async function checkOfflineAssignments() {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM orders
    WHERE status IN ('READY','PICKED_UP') AND assigned_rider_id IS NOT NULL
    ORDER BY watchdog_checked_at NULLS FIRST,id LIMIT 200`);
  for (const {id} of rows) await checkAssignment(id);
}
