import { createHash } from 'node:crypto';

export const MAX_TICKET_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const MAX_PROVIDER_RESPONSE_BYTES = Math.ceil(MAX_TICKET_ATTACHMENT_BYTES / 3) * 4 + 64 * 1024;

export class TicketAttachmentError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

type RecordValue = Record<string, unknown>;
type AttachmentInput = {
  fileName: string | null;
  mimeType: string;
  sizeBytes: bigint | number | null;
  storageKey: string;
  publicUrl: string | null;
  checksumSha256?: string | null;
};
type MessageInput = {
  externalMessageId: string | null;
  direction: string;
  rawPayload: unknown;
  ticket: {
    externalChatId: string;
    whatsappInstance: { baseUrl: string; evolutionInstanceName: string; apiKey: string };
  };
};

function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as RecordValue : null;
}

function mediaMessageFromPayload(payload: unknown, externalId: string) {
  const root = record(payload);
  if (!root) return null;
  const data = root.data;
  const candidates = [
    ...(Array.isArray(data) ? data : [data]),
    ...(Array.isArray(record(data)?.messages) ? record(data)!.messages as unknown[] : []),
    root.message,
    root,
  ];
  for (const candidate of candidates) {
    const item = record(candidate);
    const key = record(item?.key);
    const content = record(item?.message);
    if (!key || key.id !== externalId || !content) continue;
    const safeKey = {
      id: externalId,
      ...(typeof key.remoteJid === 'string' ? { remoteJid: key.remoteJid } : {}),
      ...(typeof key.fromMe === 'boolean' ? { fromMe: key.fromMe } : {}),
      ...(typeof key.participant === 'string' ? { participant: key.participant } : {}),
    };
    return { key: safeKey, message: content };
  }
  return null;
}

function tooLarge(): never {
  throw new TicketAttachmentError(413, 'attachment_too_large', 'O anexo excede o limite de 12 MiB.');
}

function unavailable(): never {
  throw new TicketAttachmentError(410, 'attachment_unavailable', 'O anexo expirou ou não está disponível na integração.');
}

function decodeBase64(value: string): Buffer {
  let encoded = value.trim();
  if (encoded.startsWith('data:')) {
    const match = /^data:[^,]*;base64,([\s\S]*)$/i.exec(encoded);
    if (!match) return unavailable();
    encoded = match[1];
  }
  encoded = encoded.replace(/\s/g, '');
  if (encoded.length > Math.ceil(MAX_TICKET_ATTACHMENT_BYTES / 3) * 4) tooLarge();
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return unavailable();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_TICKET_ATTACHMENT_BYTES) tooLarge();
  if (bytes.toString('base64') !== encoded) return unavailable();
  return bytes;
}

async function readBoundedResponse(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (declared > MAX_PROVIDER_RESPONSE_BYTES) {
    await response.body?.cancel();
    return tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return unavailable();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROVIDER_RESPONSE_BYTES) {
        await reader.cancel();
        tooLarge();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function extractProviderMedia(bytes: Buffer, contentType: string): { bytes: Buffer; fileName?: string } {
  const text = bytes.toString('utf8').trim();
  if (contentType.includes('json') || text.startsWith('{')) {
    let json: RecordValue | null = null;
    try { json = record(JSON.parse(text)); } catch { return unavailable(); }
    const data = record(json?.data);
    const message = record(json?.message);
    const nestedMessage = record(data?.message);
    const value = json?.base64 ?? json?.dataUrl ?? data?.base64 ?? data?.dataUrl
      ?? message?.base64 ?? message?.dataUrl ?? nestedMessage?.base64 ?? nestedMessage?.dataUrl;
    if (typeof value !== 'string') return unavailable();
    const fileName = json?.fileName ?? json?.filename ?? data?.fileName ?? message?.fileName;
    return { bytes: decodeBase64(value), ...(typeof fileName === 'string' ? { fileName } : {}) };
  }
  if (contentType.startsWith('text/') || text.startsWith('data:')) return { bytes: decodeBase64(text.replace(/^["']|["']$/g, '')) };
  return { bytes };
}

function detectMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 4).toString('ascii') === 'OggS') return 'audio/ogg';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
  if (bytes.subarray(0, 3).toString('ascii') === 'ID3') return 'audio/mpeg';
  return null;
}

function hasCompleteContainer(bytes: Buffer, mimeType: string) {
  if (mimeType === 'audio/ogg') {
    let offset = 0;
    while (offset < bytes.length) {
      if (offset + 27 > bytes.length || bytes.toString('ascii', offset, offset + 4) !== 'OggS') return false;
      const segments = bytes[offset + 26];
      if (offset + 27 + segments > bytes.length) return false;
      let bodySize = 0;
      for (let i = 0; i < segments; i++) bodySize += bytes[offset + 27 + i];
      offset += 27 + segments + bodySize;
      if (offset > bytes.length) return false;
    }
    return offset === bytes.length && bytes.includes(Buffer.from('OpusHead'));
  }
  if (mimeType === 'image/jpeg') return bytes.length > 4 && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) >= 3;
  if (mimeType === 'image/png') return bytes.length >= 20 && bytes.includes(Buffer.from('IEND'));
  if (mimeType === 'application/pdf') return bytes.subarray(Math.max(0, bytes.length - 1024)).includes(Buffer.from('%%EOF'));
  return true;
}

function validateBytes(bytes: Buffer, attachment: AttachmentInput) {
  if (bytes.length > MAX_TICKET_ATTACHMENT_BYTES) tooLarge();
  const detected = detectMime(bytes);
  const expected = attachment.mimeType.split(';')[0].trim().toLowerCase();
  const compatible = detected === expected || expected === 'application/octet-stream'
    || (detected === 'audio/ogg' && ['audio/opus', 'application/ogg'].includes(expected))
    || (detected === 'video/mp4' && expected === 'audio/mp4');
  if (!detected || !compatible || !hasCompleteContainer(bytes, detected) || (attachment.checksumSha256 &&
    createHash('sha256').update(bytes).digest('hex') !== attachment.checksumSha256.toLowerCase())) {
    throw new TicketAttachmentError(422, 'attachment_invalid', 'A integração não retornou um arquivo válido para o formato esperado.');
  }
  const mimeType = detected === 'video/mp4' && expected === 'audio/mp4' ? expected : detected;
  const extensions: Record<string, string> = {
    'audio/ogg': 'ogg', 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf',
    'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3',
  };
  const safeName = (attachment.fileName ?? '').split(/[\\/]/).pop()?.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 180);
  const fileName = safeName && safeName !== '.' && safeName !== '..'
    ? safeName : `anexo.${extensions[mimeType] ?? 'bin'}`;
  return { bytes, mimeType, fileName, sizeBytes: bytes.length };
}

export async function readTicketAttachment(attachment: AttachmentInput, message: MessageInput, fetcher: typeof fetch = fetch) {
  if (attachment.sizeBytes !== null && attachment.sizeBytes > MAX_TICKET_ATTACHMENT_BYTES) tooLarge();
  const embedded = [attachment.publicUrl, attachment.storageKey].find((value) => value?.startsWith('data:'));
  if (embedded) return validateBytes(decodeBase64(embedded), attachment);
  if (!message.externalMessageId) return unavailable();

  const instance = message.ticket.whatsappInstance;
  const storedMessage = mediaMessageFromPayload(message.rawPayload, message.externalMessageId);
  const key = {
    id: message.externalMessageId,
    remoteJid: message.ticket.externalChatId,
    fromMe: message.direction === 'outbound',
  };
  const bodies = [
    { message: { key }, convertToMp4: false },
    ...(storedMessage ? [{ message: storedMessage, convertToMp4: false }] : []),
  ];
  let invalid = false;
  let providerFailed = false;
  for (const body of bodies) {
    try {
      const response = await fetcher(`${instance.baseUrl.replace(/\/+$/, '')}/chat/getBase64FromMediaMessage/${encodeURIComponent(instance.evolutionInstanceName)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', apikey: instance.apiKey },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500 || response.status === 401 || response.status === 403) providerFailed = true;
        continue;
      }
      const bytes = await readBoundedResponse(response);
      const media = extractProviderMedia(bytes, response.headers.get('content-type') ?? '');
      return validateBytes(media.bytes, { ...attachment, fileName: attachment.fileName || media.fileName || null });
    } catch (error) {
      if (error instanceof TicketAttachmentError) {
        if (error.status === 413) throw error;
        invalid = true;
      } else {
        providerFailed = true;
      }
    }
  }
  if (invalid) throw new TicketAttachmentError(422, 'attachment_invalid', 'A integração não retornou um arquivo válido para o formato esperado.');
  if (providerFailed) throw new TicketAttachmentError(503, 'attachment_provider_unavailable', 'A integração de mídia está indisponível. Tente novamente.');
  return unavailable();
}
