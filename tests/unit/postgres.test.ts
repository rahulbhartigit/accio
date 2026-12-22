import { expect, it } from 'vitest';
import { postgresOptions } from '../../src/common/postgres.js';

it('uses the Neon pooler for traffic and the same branch directly for migrations', () => {
  const url = 'postgresql://test:p%40ss@ep-test-pooler.eu-west-2.aws.neon.tech/db?sslmode=require&channel_binding=require';
  const app = postgresOptions(url);
  const migration = postgresOptions(url, true);
  expect(app.connectionString).toBe(url.replace('require&', 'verify-full&'));
  expect(migration.connectionString).toBe(app.connectionString!.replace('-pooler.', '.'));
  expect(migration.enableChannelBinding).toBe(true);
  expect(postgresOptions(migration.connectionString!, true)).toEqual(migration);
});

it('leaves local and non-Neon PostgreSQL options intact', () => {
  const connectionString = 'postgresql://user@postgres-pooler.local:5432/db';
  expect(postgresOptions(connectionString, true)).toEqual({ connectionString });
});
