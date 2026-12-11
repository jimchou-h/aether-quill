import Redis from 'ioredis';
import { PlotContextCache } from './plot-context-cache';

/** Optional Redis cache: bounded connection/command latency, no offline queue or retries. */
export function createPlotContextRedisCache(url?: string): {
  cache: PlotContextCache;
  close: () => void;
} {
  if (!url) return { cache: new PlotContextCache(null), close: () => {} };
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:')
      throw new Error('invalid Redis URL');
  } catch {
    return { cache: new PlotContextCache(null), close: () => {} };
  }
  const redis = new Redis(url, {
    lazyConnect: false,
    connectTimeout: 300,
    commandTimeout: 300,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => 1000,
  });
  redis.on('error', () => {
    /* generation falls back on cache failure */
  });
  return { cache: new PlotContextCache(redis), close: () => redis.disconnect() };
}
