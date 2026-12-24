import { postgresOptions } from '../src/common/postgres.js';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { config } from '../src/common/config.js';

const pool = new pg.Pool({ ...postgresOptions(config.DATABASE_URL, true), max: 1 });

async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    // Direct session (including on Neon). Serialize competing release jobs.
    await client.query("SELECT pg_advisory_lock(hashtext('tomato-live:migrations'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    const migrationDirectory = resolve(process.cwd(), 'migrations');
    const files = (await readdir(migrationDirectory)).filter((name) => /^\d+_[\w-]+\.sql$/.test(name)).sort();

    for (const name of files) {
      const existing = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (existing.rowCount) continue;
      const sql = await readFile(resolve(migrationDirectory, name), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
        console.info(`Applied migration ${name}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    console.info(`Migrations complete (${files.length} found)`);
  } finally {
    client.release(true); // Destroy the session and release its advisory lock.
    await pool.end();
  }
}

await migrate();
