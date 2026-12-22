import type { PoolConfig } from 'pg';

// Use Neon’s pooler for request traffic and the same endpoint's direct
// connection for schema changes. Keep credentials and branch selection intact.
export function postgresOptions(connectionString: string, migration = false): PoolConfig {
  const url = new URL(connectionString);
  if (!url.hostname.endsWith('.neon.tech')) return { connectionString };

  if (migration) url.hostname = url.hostname.replace(/-pooler\./, '.');
  url.searchParams.set('sslmode', 'verify-full');
  return {
    connectionString: url.href,
    enableChannelBinding: true,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
  };
}
