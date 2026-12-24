import { expect, it } from 'vitest';
import { checkProduction } from '../../src/common/production.js';

const safe = {
  NODE_ENV: 'production',
  JWT_SECRET: 'a'.repeat(64),
  PAYMENT_WEBHOOK_SECRET: 'b'.repeat(64),
  ENABLE_EVAL_ENDPOINTS: false,
  RATE_LIMIT_ENABLED: true,
  CORS_ORIGIN: 'disabled',
};

it.each([
  { JWT_SECRET: 'dev-only-change-this-secret-before-deploy-please' },
  { PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test' },
  { PAYMENT_WEBHOOK_SECRET: safe.JWT_SECRET },
  { ENABLE_EVAL_ENDPOINTS: true },
  { RATE_LIMIT_ENABLED: false },
  { CORS_ORIGIN: '*' },
  { CORS_ORIGIN: 'https://*.example.org' },
  { CORS_ORIGIN: 'http://frontend.example.org' },
  { CORS_ORIGIN: 'https://frontend.example.org/path' },
])('rejects unsafe production configuration %o', change => {
  expect(() => checkProduction({...safe,...change})).toThrow();
});

it('allows same-origin and one explicit HTTPS client, preserving local test configuration', () => {
  checkProduction(safe);
  checkProduction({...safe,CORS_ORIGIN:'https://frontend.example.org:8443'});
  checkProduction({...safe,NODE_ENV:'test',ENABLE_EVAL_ENDPOINTS:true,CORS_ORIGIN:'*'});
});
