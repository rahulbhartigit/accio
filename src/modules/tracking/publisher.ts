import { redis } from '../../common/redis.js';

export const STREAM_MAX_LEN = 100;
export const STREAM_TTL_SECONDS = 7_200;

export function streamKey(orderId: string): string {
  return `track:stream:${orderId}`;
}

export function channelKey(orderId: string): string {
  return `track:order:${orderId}`;
}

export type TrackingEventName = 'snapshot' | 'status' | 'offer' | 'location' | 'payment';

export interface TrackingEnvelope {
  id: string;
  event: TrackingEventName;
  data: Record<string, unknown>;
}

export async function publishTrackingEvent(
  orderId: string,
  event: TrackingEventName,
  data: Record<string, unknown>,
): Promise<string | null> {
  try {
    const serialized = JSON.stringify(data);
    const id = await redis.xadd(
      streamKey(orderId),
      'MAXLEN',
      '~',
      String(STREAM_MAX_LEN),
      '*',
      'event',
      event,
      'data',
      serialized,
    );
    if (!id) return null;
    await redis
      .pipeline()
      .expire(streamKey(orderId), STREAM_TTL_SECONDS)
      .publish(channelKey(orderId), JSON.stringify({ id, event, data }))
      .exec();
    return id;
  } catch (error) {
    console.error('Failed to publish tracking event', { orderId, event, error });
    return null;
  }
}

export async function replayTrackingEvents(
  orderId: string,
  lastEventId: string,
  requireCursor = false,
): Promise<TrackingEnvelope[]> {
  // One inclusive read checks membership and captures the suffix atomically.
  if (!/^\d{1,20}-\d{1,20}$/.test(lastEventId)) return [];
  const entries = await redis.xrange(streamKey(orderId), lastEventId, '+');
  if (entries[0]?.[0] === lastEventId) entries.shift();
  else if (requireCursor) return [];
  const events: TrackingEnvelope[] = [];
  for (const [id, fields] of entries) {
    let eventName: TrackingEventName = 'status';
    let payload: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i += 2) {
      const key = fields[i];
      const value = fields[i + 1];
      if (key === 'event' && value) {
        eventName = value as TrackingEventName;
      } else if (key === 'data' && value) {
        try {
          payload = JSON.parse(value) as Record<string, unknown>;
        } catch {
          payload = {};
        }
      }
    }
    events.push({ id, event: eventName, data: payload });
  }
  return events;
}
