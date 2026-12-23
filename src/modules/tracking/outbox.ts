import type { PoolClient } from 'pg';
import { db } from '../../common/db.js';
import { redis } from '../../common/redis.js';
import { enqueueDispatchOrder, enqueueOfferTimeout } from '../dispatch/queues.js';
import { channelKey, streamKey, STREAM_MAX_LEN, STREAM_TTL_SECONDS } from './publisher.js';

type Kind = 'status' | 'payment' | 'offer';
interface Entry {
  id: string;
  order_id: string;
  version: number;
  attempts: number;
  kind: Kind;
  payload: Record<string, unknown>;
}

// Stage after incrementing the aggregate version, while holding the order lock.
export async function stageEvent(tx: PoolClient, orderId: string, kind: Kind, data: Record<string, unknown>) {
  await tx.query(
    `INSERT INTO order_outbox(order_id, version, kind, payload)
     SELECT id, version, $2, $3::jsonb FROM orders WHERE id=$1`,
    [orderId, kind, JSON.stringify({ ...data, order_id: orderId, ts: new Date().toISOString() })],
  );
}

// Deduplication, append and fanout are indivisible. Keep a high-water mark
// within each version as two distinct events can share one order version.
const publish = `
local prev = redis.call('HMGET',KEYS[2],'version','id')
if prev[1] and (tonumber(prev[1]) > tonumber(ARGV[1]) or
  (prev[1] == ARGV[1] and (string.len(prev[2]) > string.len(ARGV[2]) or
  (string.len(prev[2]) == string.len(ARGV[2]) and prev[2] >= ARGV[2])))) then return 0 end
local id = redis.call('XADD',KEYS[1],'MAXLEN','~',ARGV[5],'*','event',ARGV[3],'data',ARGV[4])
redis.call('EXPIRE',KEYS[1],ARGV[6])
redis.call('HSET',KEYS[2],'version',ARGV[1],'id',ARGV[2])
redis.call('EXPIRE',KEYS[2],ARGV[6])
redis.call('PUBLISH',KEYS[3],cjson.encode({id=id,event=ARGV[3],data=cjson.decode(ARGV[4])}))
if ARGV[7] ~= '' then redis.call('PUBLISH',ARGV[7],'{}') end
return 1`;

async function deliver(row: Entry) {
  const { order_id: orderId, kind, payload, version, id } = row;
  await redis.eval(publish, 3, streamKey(orderId), 'track:published:' + orderId, channelKey(orderId),
    version, id, kind, JSON.stringify({ ...payload, event_id: id, version }), STREAM_MAX_LEN, STREAM_TTL_SECONDS,
    kind === 'offer' && payload.rider_id ? channelKey('inbox:'+payload.rider_id) : '');
  // Queue IDs are deterministic. A replay after job completion still has to
  // pass the worker's order, deadline and active-offer checks.
  if (kind === 'status' && payload.status === 'READY' && payload.dispatch_state === 'SEARCHING' && (!payload.reason || payload.reason === 'RIDER_OFFLINE_BEFORE_PICKUP')) {
    await enqueueDispatchOrder(orderId, 'READY', payload.reason ? { attemptKey: 'v' + version } : {});
  }
  if (kind !== 'offer') return;
  const offer = String(payload.offer_id);
  if (payload.status === 'CREATED') {
    await enqueueOfferTimeout(offer, orderId, Date.parse(String(payload.expires_at)) - Date.now());
  } else if (payload.status === 'DECLINED' || payload.status === 'EXPIRED') {
    const expired = payload.status === 'EXPIRED';
    await enqueueDispatchOrder(orderId, expired ? 'OFFER_EXPIRED' : 'OFFER_DECLINED',
      { attemptKey: (expired ? 'exp-' : 'dec-') + offer });
  }
}

export async function flushOutbox(orderId?: string): Promise<number> {
  let sent = 0;
  // Lease just the oldest pending event of each order. No network calls
  // while holding SQL locks. A dead relay loses its lease after 30 seconds.
  for (let pass = 0; pass < 10; pass++) {
    const batch = await db.query<Entry>(
      `WITH due AS (
         SELECT e.id FROM order_outbox e
         WHERE e.published_at IS NULL AND e.due_at <= now() AND ($1::uuid IS NULL OR e.order_id=$1)
           AND NOT EXISTS (SELECT 1 FROM order_outbox p WHERE p.order_id=e.order_id
                           AND p.published_at IS NULL AND p.id < e.id)
         ORDER BY e.due_at,e.id LIMIT 32 FOR UPDATE SKIP LOCKED
       )
       UPDATE order_outbox o SET attempts=attempts+1, due_at=now()+interval '30 seconds'
       FROM due WHERE o.id=due.id RETURNING o.*`, [orderId ?? null]);
    if (!batch.rows.length) break;
    await Promise.all(batch.rows.map(async row => {
      try {
        await deliver(row);
        await db.query('UPDATE order_outbox SET published_at=clock_timestamp() WHERE id=$1 AND attempts=$2',
          [row.id, row.attempts]);
        sent++;
      } catch (error) {
        await db.query(`UPDATE order_outbox SET due_at=now()+make_interval(secs=>$3)
          WHERE id=$1 AND attempts=$2`, [row.id, row.attempts, Math.min(300, 2 ** row.attempts)]);
        console.error('Outbox delivery deferred', row.id, error);
      }
    }));
  }
  return sent;
}

export async function notifyCommitted(orderId: string) {
  await flushOutbox(orderId).catch(error => console.error('Outbox relay deferred', orderId, error));
}
