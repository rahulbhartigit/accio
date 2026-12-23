import { parseArgs } from 'node:util';
import { z } from 'zod';
import { runSimulation } from './simulator/run.js';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string', default: 'http://127.0.0.1:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '5' },
    customers: { type: 'string', default: '50' },
    'rider-capacity': { type: 'string', default: '2' },
    'duration-sec': { type: 'string', default: '120' },
    'drain-sec': { type: 'string', default: '75' },
    'webhook-secret': { type: 'string' },
    'burst-size': { type: 'string', default: '1' },
    seed: { type: 'string' },
    'stream-offers': { type: 'boolean' },
    'verify-db': { type: 'boolean' },
  },
});

try {
  const count = z.coerce.number().int().positive();
  const options = {
    streamOffers: !!values['stream-offers'],
    baseUrl: z.string().url().parse(values['base-url']).replace(/\/$/, ''),
    ...(values.seed !== undefined && { seed: z.coerce.number().int().parse(values.seed) }),
    orders: count.parse(values.orders),
    burstSize: count.max(100).parse(values['burst-size']),
    riders: count.max(500).parse(values.riders),
    restaurants: count.max(100).parse(values.restaurants),
    customers: count.max(500).parse(values.customers),
    riderCapacity: count.max(10).parse(values['rider-capacity']),
    durationSec: count.parse(values['duration-sec']),
    drainSec: count.parse(values['drain-sec']),
    webhookSecret: values['webhook-secret'] ?? process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    ...(values['verify-db'] && { databaseUrl: z.string().url().parse(process.env.DATABASE_URL) }),
  };
  console.info(`Simulating ${options.orders} orders and ${options.riders} riders over ${options.durationSec}s`);
  const summary = await runSimulation(options);
  console.info('SIMULATOR_SUMMARY', JSON.stringify(summary, null, 2));
  if (!summary.passed) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Simulator failed');
  process.exitCode = 1;
}
