import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../common/errors.js';

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string | undefined): ParsedSignature {
  if (!header || header.trim().length === 0) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();

    if (key === 't') {
      if (!/^\d+$/.test(value)) {
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid signature timestamp');
      }
      timestamp = Number(value);
    } else if (key === 'v1') {
      if (!/^[a-fA-F0-9]{64}$/.test(value)) {
        throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid v1 HMAC signature format');
      }
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isSafeInteger(timestamp) || signatures.length === 0) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Malformed X-Signature header');
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(secret: string, timestamp: number, rawBody: Buffer | string): string {
  const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), bodyBuf]);
  return createHmac('sha256', secret).update(signedPayload).digest('hex');
}

export function verifyWebhookSignature(options: {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): void {
  const parsed = parseSignatureHeader(options.header);
  const nowSec = options.nowSeconds ?? Math.floor(Date.now() / 1_000);

  if (Math.abs(nowSec - parsed.timestamp) > options.toleranceSeconds) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature timestamp outside tolerance window');
  }

  const expectedHex = computeWebhookSignature(options.secret, parsed.timestamp, options.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  const matched = parsed.signatures.some((sigHex) => {
    const providedBuf = Buffer.from(sigHex, 'hex');
    return expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf);
  });

  if (!matched) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Signature verification failed');
  }
}
