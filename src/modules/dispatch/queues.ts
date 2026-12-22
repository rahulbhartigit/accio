import { Queue } from 'bullmq';
import { getBullMqConnectionOptions } from '../../common/redis.js';

export const DISPATCH_QUEUE_NAME = 'dispatch-order';
export const OFFER_TIMEOUT_QUEUE_NAME = 'offer-timeout';

export type DispatchReason = 'READY' | 'OFFER_EXPIRED' | 'OFFER_DECLINED' | 'RETRY' | 'SWEEP' | 'CONTENDED';

export interface DispatchJobData {
  orderId: string;
  reason: DispatchReason;
}

export interface OfferTimeoutJobData {
  offerId: string;
  orderId: string;
}

let dispatchQueueInstance: Queue<DispatchJobData> | null = null;
let offerTimeoutQueueInstance: Queue<OfferTimeoutJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
        // A sweeper must be able to reuse a version's job ID after an
        // early run or an exhausted retry, even if no order update committed.
        removeOnComplete: true,
        removeOnFail: true,
      },
    });
  }
  return dispatchQueueInstance;
}

export function getOfferTimeoutQueue(): Queue<OfferTimeoutJobData> {
  if (!offerTimeoutQueueInstance) {
    offerTimeoutQueueInstance = new Queue<OfferTimeoutJobData>(OFFER_TIMEOUT_QUEUE_NAME, {
      connection: getBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      },
    });
  }
  return offerTimeoutQueueInstance;
}

export async function enqueueDispatchOrder(
  orderId: string,
  reason: DispatchReason,
  options?: { attemptKey?: string | number; delayMs?: number },
): Promise<void> {
  const queue = getDispatchQueue();
  const jobId = options?.attemptKey !== undefined
    ? `dispatch-${orderId}-att-${options.attemptKey}`
    : `dispatch-${orderId}`;
  try {
    await queue.add(
      'dispatch',
      { orderId, reason },
      {
        jobId,
        delay: options?.delayMs ?? 0,
      },
    );
  } catch (error) {
    // BullMQ throws or deduplicates if jobId already exists; ignore duplicate safely
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.toLowerCase().includes('already exists')) {
      console.error('Failed to enqueue dispatch-order job', { orderId, reason, error });
    }
  }
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  delayMs: number,
): Promise<void> {
  const queue = getOfferTimeoutQueue();
  try {
    await queue.add(
      'expire',
      { offerId, orderId },
      {
        jobId: `timeout-${offerId}`,
        delay: Math.max(0, Math.round(delayMs)),
      },
    );
  } catch (error) {
    console.error('Failed to enqueue offer-timeout job', { offerId, orderId, error });
  }
}

export async function cancelOfferTimeoutBestEffort(offerId: string): Promise<void> {
  try {
    const job = await getOfferTimeoutQueue().getJob(`timeout-${offerId}`);
    if (job) await job.remove();
  } catch {
    // Best-effort only — expireOffer() is idempotent and safely no-ops
  }
}

export async function closeDispatchQueues(): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if (dispatchQueueInstance) {
    const q = dispatchQueueInstance;
    dispatchQueueInstance = null;
    tasks.push(q.close());
  }
  if (offerTimeoutQueueInstance) {
    const q = offerTimeoutQueueInstance;
    offerTimeoutQueueInstance = null;
    tasks.push(q.close());
  }
  await Promise.allSettled(tasks);
}
