import { createWindow } from './window.js';
import { Worker } from 'bullmq';
import { config } from '../../common/config.js';
import { getBullMqConnectionOptions } from '../../common/redis.js';
import {
  DISPATCH_QUEUE_NAME,
  OFFER_TIMEOUT_QUEUE_NAME,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from './queues.js';
import { expireOffer, processDispatchBatch, runSweeperTick } from './service.js';

export interface WorkerHandle {
  close: () => Promise<void>;
}

export function startDispatchWorkers(options?: {
  concurrency?: number;
  enableSweeper?: boolean;
  sweeperIntervalMs?: number;
}): WorkerHandle {
  const concurrency = options?.concurrency ?? config.DISPATCH_WORKER_CONCURRENCY;
  const enableSweeper = options?.enableSweeper ?? true;
  const sweeperIntervalMs = options?.sweeperIntervalMs ?? config.SWEEPER_INTERVAL_MS;

  const batches = createWindow(processDispatchBatch,concurrency);
  const dispatchWorker = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      await batches.submit(job.data.orderId);
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency,
    },
  );

  const timeoutWorker = new Worker<OfferTimeoutJobData>(
    OFFER_TIMEOUT_QUEUE_NAME,
    async (job) => {
      await expireOffer(job.data.offerId);
    },
    {
      connection: getBullMqConnectionOptions(),
      concurrency: Math.max(2, Math.floor(concurrency / 2)),
    },
  );

  dispatchWorker.on('failed', (job, err) => {
    console.error('dispatch-order job failed', { jobId: job?.id, orderId: job?.data?.orderId, err: err.message });
  });
  timeoutWorker.on('failed', (job, err) => {
    console.error('offer-timeout job failed', { jobId: job?.id, offerId: job?.data?.offerId, err: err.message });
  });

  let sweeping = false;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (enableSweeper) {
    sweepTimer = setInterval(() => {
      if (sweeping) return;
      sweeping = true;
      runSweeperTick()
        .catch((error) => console.error('Sweeper tick failed', error))
        .finally(() => {
          sweeping = false;
        });
    }, sweeperIntervalMs);
    sweepTimer.unref?.();
  }

  return {
    close: async () => {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
      batches.flush();
      await Promise.allSettled([dispatchWorker.close(), timeoutWorker.close()]);
    },
  };
}
