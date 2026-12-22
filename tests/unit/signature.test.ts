import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/common/errors.js';
import { computeWebhookSignature, parseSignatureHeader, verifyWebhookSignature } from '../../src/modules/payments/signature.js';

const SECRET = 'whsec_aiopen_r2_test';
const NOW = 1_750_000_000;

describe('Payment webhook HMAC signature verification', () => {
  it('accepts a valid signature computed over exact raw bytes including whitespace', () => {
    const rawBody = Buffer.from('{\n  "id": "evt_1",\n  "type": "payment.succeeded"\n}', 'utf8');
    const sig = computeWebhookSignature(SECRET, NOW, rawBody);
    expect(() =>
      verifyWebhookSignature({
        header: `t=${NOW},v1=${sig}`,
        rawBody,
        secret: SECRET,
        toleranceSeconds: 300,
        nowSeconds: NOW + 10,
      }),
    ).not.toThrow();
  });

  it('supports multiple v1 signatures for secret rotation', () => {
    const rawBody = Buffer.from('{"id":"evt_2"}', 'utf8');
    const valid = computeWebhookSignature(SECRET, NOW, rawBody);
    const old = '0'.repeat(64);
    expect(parseSignatureHeader(`t=${NOW}, v1=${old}, v1=${valid}`).signatures).toHaveLength(2);
    expect(() =>
      verifyWebhookSignature({
        header: `t=${NOW}, v1=${old}, v1=${valid}`,
        rawBody,
        secret: SECRET,
        toleranceSeconds: 300,
        nowSeconds: NOW,
      }),
    ).not.toThrow();
  });

  it('rejects wrong secret, tampered body, malformed header, and stale/future timestamps', () => {
    const rawBody = Buffer.from('{"id":"evt_3","data":{"amount":100}}', 'utf8');
    const valid = computeWebhookSignature(SECRET, NOW, rawBody);
    const wrongSecret = computeWebhookSignature('wrong_secret', NOW, rawBody);
    const tampered = Buffer.from('{"id":"evt_3","data":{"amount":101}}', 'utf8');

    const badCases = [
      { header: undefined, body: rawBody, now: NOW },
      { header: 'bad-header', body: rawBody, now: NOW },
      { header: `t=${NOW},v1=${wrongSecret}`, body: rawBody, now: NOW },
      { header: `t=${NOW},v1=${valid}`, body: tampered, now: NOW },
      { header: `t=${NOW},v1=${valid}`, body: rawBody, now: NOW + 301 },
      { header: `t=${NOW},v1=${valid}`, body: rawBody, now: NOW - 301 },
    ];

    for (const c of badCases) {
      let caught: unknown;
      try {
        verifyWebhookSignature({
          header: c.header,
          rawBody: c.body,
          secret: SECRET,
          toleranceSeconds: 300,
          nowSeconds: c.now,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).statusCode).toBe(401);
      expect((caught as AppError).code).toBe('INVALID_WEBHOOK_SIGNATURE');
    }
  });
});
