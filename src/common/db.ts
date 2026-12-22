import { postgresOptions } from './postgres.js';
import pg, { type PoolClient } from 'pg';
import { config } from './config.js';

const { Pool } = pg;

export const db = new Pool({
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  ...postgresOptions(config.DATABASE_URL),
  application_name: 'tomato-live',
});

db.on('error', (error) => {
  console.error('Unexpected idle Postgres client error', error);
});

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function closeDatabase(): Promise<void> {
  await db.end();
}
