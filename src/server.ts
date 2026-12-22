import { buildApp } from './app.js';
import { config } from './common/config.js';
import { startDispatchWorkers, type WorkerHandle } from './modules/dispatch/worker-runtime.js';

const app = await buildApp();
let workerHandle: WorkerHandle | null = null;

if (config.RUN_WORKER_IN_PROCESS) {
  app.log.info('Starting embedded dispatch worker (RUN_WORKER_IN_PROCESS=true)');
  workerHandle = startDispatchWorkers();
}

app.addHook('onClose', async () => {
  if (workerHandle) {
    await workerHandle.close();
    workerHandle = null;
  }
});

try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  app.log.error(error, 'Failed to start API server');
  await app.close();
  process.exitCode = 1;
}
