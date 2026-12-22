import { Redis, type RedisOptions } from 'ioredis';
import { config } from './config.js';

export const redis = new Redis(config.REDIS_URL, {
  lazyConnect: false,
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
});

redis.on('error', (error) => {
  console.error('Unexpected Redis client error', error);
});

export function createRedisClient(overrides: RedisOptions = {}): Redis {
  const client = new Redis(config.REDIS_URL, {
    lazyConnect: false,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...overrides,
  });
  client.on('error', (error) => {
    console.error('Unexpected Redis client error', error);
  });
  return client;
}

export function getBullMqConnectionOptions(): {
  host: string;
  port: number;
  password?: string;
  username?: string;
  db?: number;
  maxRetriesPerRequest: null;
  enableReadyCheck: false;
} {
  const url = new URL(config.REDIS_URL);
  const options: {
    host: string;
    port: number;
    password?: string;
    username?: string;
    db?: number;
    maxRetriesPerRequest: null;
    enableReadyCheck: false;
  } = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 6379,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };
  if (url.password) options.password = decodeURIComponent(url.password);
  if (url.username) options.username = decodeURIComponent(url.username);
  if (url.pathname && url.pathname !== '/') {
    const dbNum = Number(url.pathname.slice(1));
    if (Number.isInteger(dbNum) && dbNum >= 0) options.db = dbNum;
  }
  return options;
}

export async function closeRedis(): Promise<void> {
  if (redis.status === 'end') return;
  await redis.quit();
}
