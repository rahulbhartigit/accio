import { postgresOptions } from '../../src/common/postgres.js';
import pg from 'pg';

export class TrackingSample {
  snapshot = false;
  delivered = false;
  locations = 0;
  dropoffEtas: number[] = [];

  async read(response: Response, orderId: string) {
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('Expected an SSE stream');
    }
    let pending = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      pending += chunk;
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) {
        const event = /^event: *(\S+)/m.exec(frame)?.[1];
        if (!event) continue; // heartbeat
        const data = JSON.parse(/^data: *(.*)$/m.exec(frame)?.[1] ?? '');
        if (data.order_id !== orderId) throw new Error('Unexpected order in stream');
        if (event === 'snapshot') this.snapshot = true;
        if (event === 'location') {
          const eta = data.eta_minutes;
          if (!Number.isFinite(eta) || eta < 1 || eta > 120) throw new Error('Invalid location ETA');
          this.locations++;
          if (data.phase === 'TO_CUSTOMER') this.dropoffEtas.push(eta);
        }
        if (event === 'status' && data.status === 'DELIVERED') {
          this.delivered = true;
          return;
        }
      }
    }
    throw new Error('Tracking ended before delivery');
  }

  get passed() {
    return this.snapshot && this.delivered && this.dropoffEtas.length >= 2 &&
      this.dropoffEtas.at(-1)! < this.dropoffEtas[0]! &&
      this.dropoffEtas.every((eta, i) => i === 0 || eta <= this.dropoffEtas[i - 1]!);
  }
}

// Use one PostgreSQL snapshot per sample so a concurrent acceptance cannot
// move a reservation between the two counts halfway through a check.
export class DatabaseCheck {
  private readonly pool: pg.Pool;
  samples = 0;
  mismatches = 0;
  overCapacity = 0;
  currentLoad = 0;

  constructor(connectionString: string, private readonly riderIds: string[]) {
    this.pool = new pg.Pool({ max: 1, connectionTimeoutMillis: 5000, ...postgresOptions(connectionString), query_timeout: 10000 });
  }

  async sample() {
    const { rows } = await this.pool.query<{ active_load: number; capacity: number; actual: number }>(
      `SELECT r.active_load, r.capacity,
        ((SELECT count(*) FROM offers WHERE rider_id = r.id AND status = 'CREATED') +
         (SELECT count(*) FROM orders WHERE assigned_rider_id = r.id AND status IN ('READY','PICKED_UP')))::int AS actual
       FROM riders r WHERE r.id = ANY($1::uuid[])`, [this.riderIds],
    );
    if (rows.length !== this.riderIds.length) throw new Error('Missing simulator riders in DATABASE_URL');
    this.samples++;
    this.currentLoad = 0;
    for (const row of rows) {
      if (row.actual !== row.active_load) this.mismatches++;
      if (row.actual > row.capacity || row.active_load > row.capacity) this.overCapacity++;
      this.currentLoad += row.active_load;
    }
  }

  async finish(orderIds: string[]) {
    await this.sample();
    const { rows } = await this.pool.query<{ delivered: number; duplicates: number }>(
      `SELECT count(*) FILTER (WHERE status = 'DELIVERED' AND accepted = 1 AND matches)::int AS delivered,
              count(*) FILTER (WHERE accepted > 1)::int AS duplicates
       FROM (
         SELECT o.id, o.status, count(f.id) AS accepted,
                bool_and(f.rider_id = o.assigned_rider_id AND f.rider_id = ANY($2::uuid[])) AS matches
         FROM orders o LEFT JOIN offers f ON f.order_id = o.id AND f.status = 'ACCEPTED'
         WHERE o.id = ANY($1::uuid[]) GROUP BY o.id
       ) result`, [orderIds, this.riderIds],
    );
    const { delivered, duplicates } = rows[0]!;
    return {
      samples: this.samples, load_mismatches: this.mismatches, capacity_violations: this.overCapacity,
      final_load: this.currentLoad, verified_deliveries: delivered, double_assignments: duplicates,
      passed: delivered === orderIds.length && !duplicates && !this.currentLoad && !this.mismatches && !this.overCapacity,
    };
  }

  close() {
    return this.pool.end();
  }
}
