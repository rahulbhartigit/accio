import { config } from './common/config.js';
import { closeDatabase } from './common/db.js';
import { closeRedis } from './common/redis.js';
import { closeDispatchQueues } from './modules/dispatch/queues.js';
import { startDispatchWorkers } from './modules/dispatch/worker-runtime.js';

console.info(`Starting Tomato Live dispatch worker (concurrency=${config.DISPATCH_WORKER_CONCURRENCY}, sweeper=${config.SWEEPER_INTERVAL_MS}ms)`);
const handle = startDispatchWorkers();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`Received ${signal}, shutting down dispatch worker gracefully...`);
  await handle.close();
  await Promise.allSettled([closeDispatchQueues(), closeDatabase(), closeRedis()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
