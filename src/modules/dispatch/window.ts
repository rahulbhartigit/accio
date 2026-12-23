import { config } from '../../common/config.js';

// A job stays active in BullMQ until its whole window has committed.
// An isolated arrival waits only one short coalescing interval.
export function createWindow(run: (ids:string[]) => Promise<void>, concurrency: number) {
  const limit = Math.min(32,concurrency);
  const windowMs = config.DISPATCH_BATCH_WINDOW_MS;
  let pending: { id:string; resolve:()=>void; reject:(error:unknown)=>void }[] = [];
  let timer: NodeJS.Timeout | undefined;
  let last = -Infinity;
  let start = 0;
  let pressure = 0;
  const flush = () => {
    clearTimeout(timer);
    const group = pending;
    pending = [];
    if (group.length) void run(group.map(job => job.id)).then(
      () => group.forEach(job => job.resolve()),
      error => group.forEach(job => job.reject(error)),
    );
  };
  function submit(id:string) {
    if (limit === 1 || !config.DISPATCH_BATCH_ENABLED || config.DISPATCH_STRATEGY !== 'weighted_greedy') {
      return run([id]);
    }
    return new Promise<void>((resolve,reject) => {
      const now = Date.now();
      if (!pending.length) start = now;
      pending.push({id,resolve,reject});
      const busy = pending.length > 1 || now-last < windowMs;
      // Recent closely spaced arrivals grow the budget. A lull resets it.
      const gap = now-last;
      pressure = gap >= windowMs ? 0 : gap < 40 ? Math.min(6,pressure+1) : Math.max(0,pressure-1);
      const budget = config.DISPATCH_ADAPTIVE_BATCH
        ? Math.min(windowMs, 5 * 2 ** pressure)
        : busy ? windowMs : 10;
      last = now;
      clearTimeout(timer);
      if (pending.length >= limit) flush();
      else timer = setTimeout(flush,Math.max(0,start+budget-now));
    });
  }
  return { submit, flush };
}
