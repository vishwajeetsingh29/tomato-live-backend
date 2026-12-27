import { describe, expect, it } from 'vitest';
import {
  computeWebhookHmacHex,
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../../src/utils/crypto';
import { UnauthorizedError } from '../../src/utils/errors';

const SECRET = 'whsec_aiopen_r2_test';

describe('Payment webhook HMAC crypto unit tests', () => {
  it('verifies exact raw body bytes with timing-safe comparison', () => {
    const raw = Buffer.from('{  "eventId": "evt_1",\n  "amount": 1000 }', 'utf8');
    const t = 1700000000;
    const v1 = computeWebhookHmacHex(SECRET, t, raw);
    const parsed = verifyWebhookSignature({
      secret: SECRET,
      signatureHeader: `t=${t},v1=${v1}`,
      rawBody: raw,
      nowSeconds: t + 10,
      toleranceSeconds: 300,
    });
    expect(parsed.timestamp).toBe(t);
    expect(parsed.v1Hex).toBe(v1);
  });

  it('rejects re-serialized JSON bytes that alter whitespace', () => {
    const raw = Buffer.from('{  "eventId": "evt_1", "amount": 1000 }', 'utf8');
    const compacted = Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8'))), 'utf8');
    const t = 1700000000;
    const v1 = computeWebhookHmacHex(SECRET, t, raw);

    expect(() =>
      verifyWebhookSignature({
        secret: SECRET,
        signatureHeader: `t=${t},v1=${v1}`,
        rawBody: compacted,
        nowSeconds: t + 10,
        toleranceSeconds: 300,
      }),
    ).toThrow(UnauthorizedError);
  });

  it('rejects expired timestamps and malformed headers', () => {
    const raw = Buffer.from('{"a":1}', 'utf8');
    const t = 1700000000;
    const v1 = computeWebhookHmacHex(SECRET, t, raw);

    expect(() => parseSignatureHeader(undefined)).toThrow(UnauthorizedError);
    expect(() => parseSignatureHeader('t=abc,v1=123')).toThrow(UnauthorizedError);
    expect(() =>
      verifyWebhookSignature({
        secret: SECRET,
        signatureHeader: `t=${t},v1=${v1}`,
        rawBody: raw,
        nowSeconds: t + 301,
        toleranceSeconds: 300,
      }),
    ).toThrow(UnauthorizedError);
  });
});
