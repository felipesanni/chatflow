import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const ATTACHMENT_DOWNLOAD_TTL_SECONDS = 300;

const grantSchema = z.object({
  ticketId: z.string().uuid(),
  attachmentId: z.string().uuid(),
  tokenId: z.string().uuid(),
  expiresAt: z.number().int().positive(),
});

type DownloadGrant = z.infer<typeof grantSchema>;

function uuidBytes(value: string) {
  return Buffer.from(value.replace(/-/g, ''), 'hex');
}

function bytesUuid(bytes: Buffer) {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function downloadKey(secret: string) {
  return createHmac('sha256', secret).update('chatflow:ticket-attachment-download:v1').digest();
}

export function createAttachmentDownloadGrant(
  ids: Omit<DownloadGrant, 'expiresAt'>,
  secret: string,
  now = Date.now(),
) {
  const grant = grantSchema.parse({ ...ids, expiresAt: now + ATTACHMENT_DOWNLOAD_TTL_SECONDS * 1000 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', downloadKey(secret), iv);
  const expiration = Buffer.alloc(8);
  expiration.writeBigUInt64BE(BigInt(grant.expiresAt));
  const payload = Buffer.concat([uuidBytes(grant.ticketId), uuidBytes(grant.attachmentId), uuidBytes(grant.tokenId), expiration]);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return {
    value: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url'),
    expiresAt: grant.expiresAt,
  };
}

export function readAttachmentDownloadGrant(value: string, secret: string, now = Date.now()) {
  if (!/^[A-Za-z0-9_-]{40,1024}$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value || bytes.length < 29) return null;
    const decipher = createDecipheriv('aes-256-gcm', downloadKey(secret), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const payload = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    if (payload.length !== 56) return null;
    const parsed = grantSchema.safeParse({
      ticketId: bytesUuid(payload.subarray(0, 16)), attachmentId: bytesUuid(payload.subarray(16, 32)),
      tokenId: bytesUuid(payload.subarray(32, 48)), expiresAt: Number(payload.readBigUInt64BE(48)),
    });
    if (!parsed.success) return null;
    return { ...parsed.data, expired: parsed.data.expiresAt <= now };
  } catch {
    return null;
  }
}

// Fastify limits each route parameter to 100 characters by default.
export function attachmentDownloadPath(grant: string) {
  return `/api/external/attachment-downloads/${grant.slice(0, 56)}/${grant.slice(56)}`;
}

export function isOggAttachment(mimeType: string) {
  return ['audio/ogg', 'audio/opus', 'application/ogg'].includes(mimeType.split(';')[0].trim().toLowerCase());
}

export function parseAttachmentByteRange(range: string | undefined, size: number) {
  if (!range) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2]) || size <= 0) return false;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start || (!match[1] && Number(match[2]) === 0)) return false;
  return { start, end };
}
