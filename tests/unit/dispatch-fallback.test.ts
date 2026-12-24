import { expect, it, vi } from 'vitest';
import { runFallbacks } from '../../src/modules/dispatch/fallback.js';
import { config } from '../../src/common/config.js';

const order = (id: string, lng: number) => ({ id, pickup_lat: 0, pickup_lng: lng });
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it('starts disjoint searches together but waits for every earlier overlapping pickup', async () => {
  // At the equator 0.4 degrees is about 44 km. The middle pickup overlaps both.
  const west = gate();
  const east = gate();
  const started: string[] = [];
  const pending = runFallbacks([order('west',0),order('east',0.4),order('middle',0.2)], async id => {
    started.push(id);
    if (id === 'west') await west.wait;
    if (id === 'east') await east.wait;
  });
  await Promise.resolve();
  expect(started).toEqual(['west','east']);
  east.release();
  await new Promise(resolve => setImmediate(resolve));
  expect(started).toEqual(['west','east']);
  west.release();
  await pending;
  expect(started).toEqual(['west','east','middle']);
});

it('uses the largest configured search radius and respects overlap across the date line', async ({onTestFinished}) => {
  const original = config.DISPATCH_RADIUS_STEPS_KM;
  onTestFinished(() => { config.DISPATCH_RADIUS_STEPS_KM = original; });
  config.DISPATCH_RADIUS_STEPS_KM = [3,30,10];
  const block = gate();
  const dispatch = vi.fn(async (id:string) => { if (id === 'first') await block.wait; });
  const pending = runFallbacks([order('first',179.8),order('second',-179.8)],dispatch);
  await Promise.resolve();
  expect(dispatch.mock.calls).toEqual([['first']]);
  block.release();
  await pending;
  expect(dispatch.mock.calls).toEqual([['first'],['second']]);
});

it('drains independent work before reporting failure and does not overtake a failed neighbor', async () => {
  const block = gate();
  const finished = vi.fn();
  const dispatch = vi.fn(async (id:string) => {
    if (id === 'first') throw new Error('retry window');
    await block.wait;
  });
  const pending = runFallbacks([order('first',0),order('near',0),order('far',1)],dispatch)
    .catch(finished);
  await new Promise(resolve => setImmediate(resolve));
  expect(finished).not.toHaveBeenCalled();
  expect(dispatch.mock.calls).toEqual([['first'],['far']]);
  block.release();
  await pending;
  expect(finished).toHaveBeenCalledWith(expect.objectContaining({message:'retry window'}));
});
