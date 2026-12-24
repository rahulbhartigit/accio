import { allZones, queueName } from './partitions.js';
import { createWindow } from './window.js';
import { Worker } from 'bullmq';
import { config } from '../../common/config.js';
import { redis, getBullMqConnectionOptions } from '../../common/redis.js';
import {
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

  const zones = config.DISPATCH_WORKER_ZONE < 0 ? allZones() : [config.DISPATCH_WORKER_ZONE];
  const dispatch = zones.map((zone,index) => {
    const slots = Math.max(1,Math.floor(concurrency/zones.length)+Number(index < concurrency%zones.length));
    const batches = createWindow(processDispatchBatch,slots);
    const worker = new Worker<DispatchJobData>(queueName(zone),
      job => batches.submit(job.data.orderId),
      {connection:getBullMqConnectionOptions(),concurrency:slots});
    worker.on('failed',(job,err) => {
      console.error('dispatch-order job failed',{zone,jobId:job?.id,orderId:job?.data.orderId,err:err.message});
    });
    return {worker,batches};
  });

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

  timeoutWorker.on('failed', (job, err) => {
    console.error('offer-timeout job failed', { jobId: job?.id, offerId: job?.data?.offerId, err: err.message });
  });

  let sweeping: Promise<unknown> | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (enableSweeper) {
    sweepTimer = setInterval(() => {
      if (sweeping) return;
      sweeping = runSweeperTick()
        .then(async () => {
          if (config.REQUIRE_WORKER_HEARTBEAT && dispatch.every(({worker}) => worker.isRunning()) && timeoutWorker.isRunning()) {
            await redis.set('dispatch:worker:heartbeat', 'ok', 'PX', Math.max(30000, sweeperIntervalMs * 6));
          }
        })
        .catch((error) => console.error('Sweeper tick failed', error))
        .finally(() => {
          sweeping = undefined;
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
      for (const {batches} of dispatch) batches.flush();
      await Promise.allSettled([...dispatch.map(({worker}) => worker.close()), timeoutWorker.close(), sweeping]);
    },
  };
}
