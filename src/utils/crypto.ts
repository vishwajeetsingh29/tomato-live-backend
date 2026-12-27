import crypto from 'node:crypto';
import { UnauthorizedError } from './errors';

export interface ParsedWebhookSignature {
  timestamp: number;
  v1Hex: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedWebhookSignature {
  if (!headerValue || !headerValue.trim()) {
    throw new UnauthorizedError('Missing X-Signature header', 'MISSING_SIGNATURE');
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let timestampStr: string | undefined;
  let v1Hex: string | undefined;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const val = part.slice(eqIndex + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') v1Hex = val;
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr)) {
    throw new UnauthorizedError('Invalid signature timestamp format', 'INVALID_SIGNATURE_FORMAT');
  }
  if (!v1Hex || !/^[a-fA-F0-9]{64}$/.test(v1Hex)) {
    throw new UnauthorizedError('Invalid signature v1 hex format', 'INVALID_SIGNATURE_FORMAT');
  }

  const timestamp = Number.parseInt(timestampStr, 10);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new UnauthorizedError('Invalid signature timestamp value', 'INVALID_SIGNATURE_FORMAT');
  }

  return { timestamp, v1Hex: v1Hex.toLowerCase() };
}

export function computeWebhookHmacHex(
  secret: string,
  timestamp: number,
  rawBody: Buffer | string,
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${bodyStr}`, 'utf8')
    .digest('hex');
}

export function verifyWebhookSignature(params: {
  secret: string;
  signatureHeader: string | undefined;
  rawBody: Buffer;
  nowSeconds?: number;
  toleranceSeconds: number;
}): ParsedWebhookSignature {
  const parsed = parseSignatureHeader(params.signatureHeader);
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (Math.abs(now - parsed.timestamp) > params.toleranceSeconds) {
    throw new UnauthorizedError(
      'Webhook signature timestamp outside allowed tolerance window',
      'WEBHOOK_TIMESTAMP_EXPIRED',
    );
  }

  const expectedHex = computeWebhookHmacHex(params.secret, parsed.timestamp, params.rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.v1Hex, 'hex');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    throw new UnauthorizedError('Webhook signature verification failed', 'INVALID_WEBHOOK_SIGNATURE');
  }

  return parsed;
}
