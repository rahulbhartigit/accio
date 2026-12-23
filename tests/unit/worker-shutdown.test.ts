import { expect, it, vi } from 'vitest';
import { startDispatchWorkers } from '../../src/modules/dispatch/worker-runtime.js';

const sweep = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../../src/modules/dispatch/service.js', () => ({
  runSweeperTick:sweep, processDispatchBatch:vi.fn(), expireOffer:vi.fn(),
}));
vi.mock('../../src/common/redis.js', () => ({getBullMqConnectionOptions:()=>({})}));
vi.mock('bullmq', () => ({
  Worker:class {
    on() {}
    async close() {}
  },
}));

it('waits for the active sweep before returning control to pool shutdown',async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    sweep.mockReturnValue(new Promise<void>(resolve=>{ release=resolve; }));
    const worker=startDispatchWorkers({sweeperIntervalMs:10});
    await vi.advanceTimersByTimeAsync(10);
    const closed=vi.fn();
    const closing=worker.close().then(closed);
    await vi.advanceTimersByTimeAsync(100);
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(closed).not.toHaveBeenCalled();
    release();
    await closing;
    expect(closed).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
