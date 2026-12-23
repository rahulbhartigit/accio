import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../src/common/config.js';
import { matchOrders, type MatchOrder } from '../../src/modules/dispatch/matching.js';
import { createWindow } from '../../src/modules/dispatch/window.js';
import { feasibleTrip } from '../../src/modules/dispatch/itinerary.js';

const edge = (id:string, cost:number, slots=1) => ({id,cost,slots});
const now = 1_800_000_000_000;
const order = (id:string, candidates:MatchOrder['candidates'], age=0) => ({id, candidates,readyMs:now-age});
const defaults = {...config};
afterEach(() => {
  Object.assign(config,defaults);
  vi.useRealTimers();
});

describe('capacitated min-cost matching', () => {
  it('moves a flexible order off the only rider available to a constrained order', () => {
    const input = [order('a',[edge('r1',0),edge('r2',5)]),order('b',[edge('r1',1)])];
    expect(matchOrders(input,now)).toEqual(new Map([['a','r2'],['b','r1']]));
  });

  it('prefers older orders at capacity and spreads work before stacking slots', () => {
    const choices = [edge('r1',0,2),edge('r2',4)];
    const input = [order('a',choices),order('b',choices),order('c',choices),order('d',[edge('r2',9)],60_000)];
    const selected = matchOrders(input,now);
    expect(selected.size).toBe(3);
    expect(selected.get('d')).toBe('r2');
    expect(new Set(matchOrders(input.slice(0,2),now).values()).size).toBe(2);
    expect(matchOrders([order('empty',[]),order('full',[edge('r',0,0)])],now).size).toBe(0);
  });

  it('agrees with exhaustive search on small overlapping graphs', () => {
    let seed = 12;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let trial=0; trial<100; trial++) {
      const input = Array.from({length:4},(_,i) => order(String(i),
        ['a','b','c'].filter(() => random()>0.3).map(id => edge(id,Math.floor(random()*12)))));
      function best(index:number, used:string[]):number {
        const current = input[index];
        if (!current) return 0;
        return Math.min(100+best(index+1,used),...current.candidates
          .filter(c => !used.includes(c.id)).map(c => c.cost+best(index+1,[...used,c.id])));
      }
      const result = matchOrders(input,now);
      expect(new Set(result.values()).size).toBe(result.size);
      const cost = input.reduce((sum,o) => sum+(o.candidates.find(c => c.id===result.get(o.id))?.cost ?? 100),0);
      expect(cost).toBe(best(0,[]));
    }
  });
});

describe('adaptive worker windows', () => {
  it('grows the budget during a burst then resets it after a lull',async () => {
    vi.useFakeTimers();
    const run = vi.fn(async (_ids:string[]) => {});
    const window = createWindow(run,8);
    const first = window.submit('cold');
    await vi.advanceTimersByTimeAsync(5);
    await first;
    const burst = ['a','b','c'].map(id=>window.submit(id));
    await vi.advanceTimersByTimeAsync(39);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(burst);
    expect(run).toHaveBeenLastCalledWith(['a','b','c']);
    await vi.advanceTimersByTimeAsync(300);
    const isolated = window.submit('next');
    await vi.advanceTimersByTimeAsync(5);
    await isolated;
    expect(run).toHaveBeenLastCalledWith(['next']);
  });

  it('never extends a crowded window beyond its first job deadline',async () => {
    vi.useFakeTimers();
    const run = vi.fn(async (_ids:string[]) => {});
    const window = createWindow(run,8);
    const jobs = Array.from({length:7},(_,i)=>window.submit(String(i)));
    await vi.advanceTimersByTimeAsync(249);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(jobs);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('retains Phase 10 timing when adaptive mode is disabled', async () => {
    config.DISPATCH_ADAPTIVE_BATCH=false;
    vi.useFakeTimers();
    const run = vi.fn(async (_ids:string[]) => {});
    const window = createWindow(run,8);
    const first = window.submit('a');
    await vi.advanceTimersByTimeAsync(10);
    await first;
    expect(run).toHaveBeenCalledWith(['a']);
    const second = window.submit('b');
    await vi.advanceTimersByTimeAsync(150);
    const third = window.submit('c');
    await vi.advanceTimersByTimeAsync(99);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([second,third]);
    expect(run).toHaveBeenLastCalledWith(['b','c']);
  });

  it('flushes a full batch immediately and returns errors to every waiting job', async () => {
    const window = createWindow(async () => { throw new Error('retry batch'); },2);
    const results = await Promise.allSettled([window.submit('a'),window.submit('b')]);
    expect(results.map(r => r.status)).toEqual(['rejected','rejected']);
  });

  it('bypasses batching for disabled and distance-only modes',async () => {
    const run = vi.fn(async (_ids:string[]) => {});
    config.DISPATCH_BATCH_ENABLED=false;
    await createWindow(run,8).submit('a');
    config.DISPATCH_BATCH_ENABLED=true;
    config.DISPATCH_STRATEGY='nearest_available';
    await createWindow(run,8).submit('b');
    expect(run.mock.calls).toEqual([[['a']],[['b']]]);
  });
});

it('accounts for opposing dropoffs even when both meals have the same pickup', () => {
  const pickup = {lat:0,lng:0};
  const north = {lat:0.03,lng:0};
  const south = {lat:-0.03,lng:0};
  const stops = [{...pickup,readyMs:now,dropoff:north}];
  expect(feasibleTrip(pickup,pickup,south,stops,now)).toBe(false);
  expect(feasibleTrip(pickup,pickup,north,stops,now)).toBe(true);
});
