import { defineConfig } from 'vitest/config';

// Never inherit the application's Neon URL, queue or Gemini credentials.
export default defineConfig({
  test: {
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://tomato:tomato@127.0.0.1:55432/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379',
      DOTENV_CONFIG_PATH: '/dev/null',
      LLM_PROVIDER: 'none',
      GEMINI_API_KEY: '',
      LOG_LEVEL: 'silent',
      RATE_LIMIT_ENABLED: 'true',
      ENABLE_EVAL_ENDPOINTS: 'false',
    },
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
    fileParallelism: false,
  },
});
