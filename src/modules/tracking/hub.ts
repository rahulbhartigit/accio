import type { Redis } from 'ioredis';
import { createRedisClient } from '../../common/redis.js';
import { channelKey, type TrackingEnvelope } from './publisher.js';

export type TrackingListener = (envelope: TrackingEnvelope) => void;

interface ClientEntry {
  userId: string;
  listener: TrackingListener;
}

class TrackingHub {
  private subscriber: Redis | null = null;
  private subscriberReady: Promise<void> | null = null;
  private readonly channels = new Map<string, Set<ClientEntry>>();
  private readonly subscribing = new Map<string, Promise<unknown>>();
  private readonly userCounts = new Map<string, number>();
  private totalClients = 0;

  getTotalClients(): number {
    return this.totalClients;
  }

  getUserClientCount(userId: string): number {
    return this.userCounts.get(userId) ?? 0;
  }

  private async ensureSubscriber(): Promise<Redis> {
    if (this.subscriber && this.subscriber.status !== 'end') {
      if (this.subscriberReady) await this.subscriberReady;
      return this.subscriber;
    }

    const sub = createRedisClient({ maxRetriesPerRequest: null, enableReadyCheck: true });
    sub.on('message', (channel, message) => {
      const prefix = 'track:order:';
      if (!channel.startsWith(prefix)) return;
      const orderId = channel.slice(prefix.length);
      const listeners = this.channels.get(orderId);
      if (!listeners || listeners.size === 0) return;

      let envelope: TrackingEnvelope;
      try {
        envelope = JSON.parse(message) as TrackingEnvelope;
      } catch {
        return;
      }
      for (const entry of listeners) {
        try {
          entry.listener(envelope);
        } catch {
          // Listener errors must never disrupt sibling subscribers
        }
      }
    });

    this.subscriber = sub;
    this.subscriberReady = sub.status === 'ready'
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          const onReady = () => {
            cleanup();
            resolve();
          };
          const onError = (error: Error) => {
            cleanup();
            reject(error);
          };
          const cleanup = () => {
            sub.off('ready', onReady);
            sub.off('error', onError);
          };
          sub.once('ready', onReady);
          sub.once('error', onError);
        });

    await this.subscriberReady;
    return sub;
  }

  async subscribe(orderId: string, userId: string, listener: TrackingListener): Promise<() => Promise<void>> {
    const sub = await this.ensureSubscriber();
    let set = this.channels.get(orderId);
    if (!set) {
      set = new Set<ClientEntry>();
      this.channels.set(orderId, set);
      this.subscribing.set(orderId,sub.subscribe(channelKey(orderId)));
    }

    const entry: ClientEntry = { userId, listener };
    set.add(entry);
    this.totalClients += 1;
    this.userCounts.set(userId, (this.userCounts.get(userId) ?? 0) + 1);

    let unsubscribed = false;
    const unsubscribe = async () => {
      if (unsubscribed) return;
      unsubscribed = true;

      const currentSet = this.channels.get(orderId);
      if (currentSet?.delete(entry)) {
        this.totalClients = Math.max(0, this.totalClients - 1);
        const remaining = (this.userCounts.get(userId) ?? 1) - 1;
        if (remaining <= 0) this.userCounts.delete(userId);
        else this.userCounts.set(userId, remaining);

        if (currentSet.size === 0) {
          this.channels.delete(orderId);
          this.subscribing.delete(orderId);
          if (this.subscriber && this.subscriber.status !== 'end') {
            await this.subscriber.unsubscribe(channelKey(orderId)).catch(() => undefined);
          }
        }
      }
    };
    try {
      // A second connection must not read its snapshot before Redis acknowledges the first.
      await this.subscribing.get(orderId);
      return unsubscribe;
    } catch (error) {
      await unsubscribe();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.subscribing.clear();
    this.channels.clear();
    this.userCounts.clear();
    this.totalClients = 0;
    const sub = this.subscriber;
    this.subscriber = null;
    this.subscriberReady = null;
    if (sub && sub.status !== 'end') {
      await sub.quit().catch(() => undefined);
    }
  }
}

export const trackingHub = new TrackingHub();

export function compareStreamIds(a: string, b: string): number {
  const [aMsStr = '0', aSeqStr = '0'] = a.split('-');
  const [bMsStr = '0', bSeqStr = '0'] = b.split('-');
  const aMs = BigInt(aMsStr);
  const bMs = BigInt(bMsStr);
  if (aMs !== bMs) return aMs < bMs ? -1 : 1;
  const aSeq = BigInt(aSeqStr);
  const bSeq = BigInt(bSeqStr);
  if (aSeq !== bSeq) return aSeq < bSeq ? -1 : 1;
  return 0;
}
