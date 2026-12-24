interface Settings {
  NODE_ENV: string;
  JWT_SECRET: string;
  PAYMENT_WEBHOOK_SECRET: string;
  CORS_ORIGIN: string;
  ENABLE_EVAL_ENDPOINTS: boolean;
  RATE_LIMIT_ENABLED: boolean;
}

export function checkProduction(env: Settings) {
  if (env.NODE_ENV !== 'production') return;
  if (env.JWT_SECRET === 'dev-only-change-this-secret-before-deploy-please' || env.JWT_SECRET.trim().length < 32) {
    throw new Error('Set a private JWT_SECRET in production');
  }
  if (env.PAYMENT_WEBHOOK_SECRET.trim().length < 32 || env.PAYMENT_WEBHOOK_SECRET === env.JWT_SECRET) {
    throw new Error('Use a separate private PAYMENT_WEBHOOK_SECRET of at least 32 characters');
  }
  if (env.ENABLE_EVAL_ENDPOINTS || !env.RATE_LIMIT_ENABLED) {
    throw new Error('Production requires rate limiting and disabled evaluation endpoints');
  }
  if (env.CORS_ORIGIN !== 'disabled') {
    const origin = URL.parse(env.CORS_ORIGIN);
    if (!origin || origin.protocol !== 'https:' || origin.origin !== env.CORS_ORIGIN || origin.hostname.includes('*')) {
      throw new Error('Set CORS_ORIGIN to one HTTPS origin or disabled');
    }
  }
}
