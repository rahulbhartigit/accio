import { queueName, zoneFor } from './partitions.js';
import { db } from '../../common/db.js';
import { config } from '../../common/config.js';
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

const dispatchQueues = new Map<string, Queue<DispatchJobData>>();
let offerTimeoutQueueInstance: Queue<OfferTimeoutJobData> | null = null;

export function getDispatchQueue(zone=0): Queue<DispatchJobData> {
  const name = queueName(zone);
  let dispatchQueueInstance = dispatchQueues.get(name);
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue<DispatchJobData>(name, {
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
    dispatchQueues.set(name,dispatchQueueInstance);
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
  let zone = 0;
  if (config.DISPATCH_ZONES > 1) {
    const order = (await db.query('SELECT pickup_lat,pickup_lng FROM orders WHERE id=$1',[orderId])).rows[0];
    if (!order) return;
    zone = zoneFor(order.pickup_lat,order.pickup_lng);
  }
  const queue = getDispatchQueue(zone);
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
      throw error;
    }
  }
}

export async function enqueueOfferTimeout(
  offerId: string,
  orderId: string,
  delayMs: number,
): Promise<void> {
  const queue = getOfferTimeoutQueue();
  await queue.add('expire', { offerId, orderId }, {
    jobId: `timeout-${offerId}`, delay: Math.max(0, Math.round(delayMs)),
  });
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
  for (const queue of dispatchQueues.values()) tasks.push(queue.close());
  dispatchQueues.clear();
  if (offerTimeoutQueueInstance) {
    const q = offerTimeoutQueueInstance;
    offerTimeoutQueueInstance = null;
    tasks.push(q.close());
  }
  await Promise.allSettled(tasks);
}
