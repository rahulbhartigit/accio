import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { db } from '../../src/common/db.js';

it('upgrades the previous schema and repairs only cancelled orders with a recorded refund', async () => {
  const tx = await db.connect();
  const schema = `migration_${randomUUID().replaceAll('-', '')}`;
  const migrate = async (name: string) => tx.query(await readFile(`migrations/${name}.sql`, 'utf8'));
  try {
    await tx.query('BEGIN');
    await tx.query(`CREATE SCHEMA ${schema}`);
    await tx.query(`SET LOCAL search_path TO ${schema}`);
    await migrate('001_auth');
    await migrate('002_core_schema');
    await tx.query(`
      INSERT INTO users (name, role, password_hash) VALUES ('Alice', 'customer', 'unused'), ('Cafe', 'restaurant', 'unused');
      INSERT INTO restaurants (id, name, lat, lng) SELECT id, name, 12, 77 FROM users WHERE role = 'restaurant';
      INSERT INTO orders (customer_id, restaurant_id, status, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
        SELECT u.id, r.id, s.status::order_status, s.total, 12, 77, 12, 77
        FROM users u CROSS JOIN restaurants r
        CROSS JOIN (VALUES ('CANCELLED', 100), ('CANCELLED', 200), ('PLACED', 300)) AS s(status, total)
        WHERE u.role = 'customer';
      INSERT INTO payments (order_id, amount, status)
        SELECT id, total, (CASE WHEN total = 200 THEN 'PENDING' ELSE 'REFUNDED' END)::payment_status FROM orders;
    `);
    await migrate('003_dispatch_and_order_recovery');
    const result = await tx.query('SELECT total, payment_status, version, next_dispatch_at FROM orders ORDER BY total');
    expect(result.rows).toEqual([
      { total: 100, payment_status: 'REFUNDED', version: 2, next_dispatch_at: null },
      { total: 200, payment_status: 'PENDING', version: 1, next_dispatch_at: null },
      { total: 300, payment_status: 'PENDING', version: 1, next_dispatch_at: null },
    ]);
  } finally {
    await tx.query('ROLLBACK');
    tx.release();
  }
});
