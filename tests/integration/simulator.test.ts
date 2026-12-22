import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { DatabaseCheck } from '../../scripts/simulator/checks.js';
import { config } from '../../src/common/config.js';
import { closeDatabase, db } from '../../src/common/db.js';

describe('simulator PostgreSQL verification', () => {
  afterAll(closeDatabase);

  it('remembers an inconsistent load sample even after both deliveries finish', async () => {
    const rider = randomUUID();
    const customer = randomUUID();
    const restaurant = randomUUID();
    const ids = [randomUUID(), randomUUID()];
    const check = new DatabaseCheck(config.DATABASE_URL, [rider]);
    try {
      await db.query(
        `INSERT INTO users (id, role, name, password_hash) VALUES
         ($1, 'rider', 'Test rider', 'unused'), ($2, 'customer', 'Test customer', 'unused'),
         ($3, 'restaurant', 'Test restaurant', 'unused')`, [rider, customer, restaurant],
      );
      await db.query('INSERT INTO riders (id, capacity, active_load) VALUES ($1, 1, 1)', [rider]);
      await db.query("INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, 'Test', 0, 0)", [restaurant]);
      await db.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, assigned_rider_id, status,
                            total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
         SELECT id, $2, $3, $4, 'PICKED_UP', 500, 0, 0, 1, 1 FROM unnest($1::uuid[]) AS id`,
        [ids, customer, restaurant, rider],
      );
      // The counter is within the CHECK constraint but the actual assignments exceed capacity.
      await check.sample();
      await db.query("UPDATE orders SET status = 'DELIVERED' WHERE id = ANY($1::uuid[])", [ids]);
      await db.query('UPDATE riders SET active_load = 0 WHERE id = $1', [rider]);
      expect(await check.finish(ids)).toMatchObject({
        passed: false, samples: 2, load_mismatches: 1, capacity_violations: 1,
        final_load: 0, verified_deliveries: 0, // delivered without matching accepted offers
      });
    } finally {
      await check.close();
      await db.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [ids]);
      await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[rider, customer, restaurant]]);
    }
  });
});
