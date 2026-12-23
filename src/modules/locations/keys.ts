export const REDIS_KEYS = {
  onlineSince: (id: string) => `rider:online_since:${id}`,
  ridersGeo: 'riders:geo',
  ridersLastSeen: 'riders:last_seen',
  historyQueue: 'loc:history:stream',
  riderPos: (riderId: string) => `rider:pos:${riderId}`,
  riderActiveOrders: (riderId: string) => `rider:active_orders:${riderId}`,
  orderEtaState: (orderId: string) => `order:eta_state:${orderId}`,
} as const;
