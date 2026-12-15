import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readTicketAttachment, TicketAttachmentError, MAX_TICKET_ATTACHMENT_BYTES } from '../src/lib/ticket-attachment-reader.js';

const fixture = (name: string) => readFile(new URL(`./fixtures/attachments/${name}`, import.meta.url));
const message = {
  externalMessageId: 'provider-message', direction: 'inbound',
  rawPayload: { data: { key: { id: 'provider-message', remoteJid: '123@c.us' }, message: { audioMessage: { mediaKey: 'private' } } } },
  ticket: {
    externalChatId: '123@c.us',
    whatsappInstance: { baseUrl: 'https://evolution.example.test', evolutionInstanceName: 'instance', apiKey: 'server-secret' },
  },
};
const attachment = (mimeType: string, fileName: string) => ({
  mimeType, fileName, sizeBytes: null, storageKey: 'https://mmg.whatsapp.net/encrypted.enc', publicUrl: null,
});

test('recovers playable and readable formats from the configured Evolution instance', async () => {
  for (const [name, mime] of [
    ['audio.ogg', 'audio/ogg'], ['imagem.jpg', 'image/jpeg'],
    ['imagem.png', 'image/png'], ['documento.pdf', 'application/pdf'],
  ]) {
    const bytes = await fixture(name);
    let calls = 0;
    const fetcher: typeof fetch = async (input, init) => {
      calls++;
      assert.equal(String(input), 'https://evolution.example.test/chat/getBase64FromMediaMessage/instance');
      assert.equal(new Headers(init?.headers).get('apikey'), 'server-secret');
      assert.equal(JSON.parse(String(init?.body)).convertToMp4, false);
      return Response.json({ base64: bytes.toString('base64'), mimetype: mime });
    };
    const result = await readTicketAttachment(attachment(mime, name), message, fetcher);
    assert.equal(calls, 1);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.mimeType, mime);
    assert.equal(result.fileName, name);
    assert.equal(result.sizeBytes, bytes.length);
  }
});

test('rejects encrypted bytes, oversized files, expired media and provider failures', async () => {
  const item = attachment('application/pdf', 'doc.pdf');
  const check = (status: number, code: string) => (error: unknown) =>
    error instanceof TicketAttachmentError && error.status === status && error.code === code;
  await assert.rejects(readTicketAttachment(item, message, async () => new Response(Buffer.alloc(100, 0x7a))),
    check(422, 'attachment_invalid'));
  await assert.rejects(readTicketAttachment({ ...item, sizeBytes: BigInt(MAX_TICKET_ATTACHMENT_BYTES + 1) }, message,
    async () => { throw new Error('must not call provider'); }), check(413, 'attachment_too_large'));
  await assert.rejects(readTicketAttachment(item, message, async () => new Response(null, { status: 404 })),
    check(410, 'attachment_unavailable'));
  await assert.rejects(readTicketAttachment(item, message, async () => new Response(null, { status: 503 })),
    check(503, 'attachment_provider_unavailable'));
  await assert.rejects(readTicketAttachment(item, message, async () => new Response(null, {
    headers: { 'content-length': String(MAX_TICKET_ATTACHMENT_BYTES * 2) },
  })), check(413, 'attachment_too_large'));
});

test('reads embedded files without fetching and rejects truncated containers', async () => {
  const bytes = await fixture('documento.pdf');
  const item = attachment('application/pdf', '../documento.pdf');
  const noFetch: typeof fetch = async () => { throw new Error('unexpected fetch'); };
  const result = await readTicketAttachment({ ...item, publicUrl: `data:application/pdf;base64,${bytes.toString('base64')}` }, message, noFetch);
  assert.equal(result.fileName, 'documento.pdf');
  await assert.rejects(readTicketAttachment({ ...item, publicUrl: 'data:application/pdf;base64,JVBERi0xLjQ=' }, message, noFetch),
    (error: unknown) => error instanceof TicketAttachmentError && error.status === 422);
});

test('uses the provider filename when the attachment has no name', async () => {
  const bytes = await fixture('imagem.jpg');
  const result = await readTicketAttachment(attachment('image/jpeg', ''), message,
    async () => Response.json({ base64: bytes.toString('base64'), fileName: '../foto.jpg' }));
  assert.equal(result.fileName, 'foto.jpg');
});

test('retries with the stored message when the provider cannot resolve the key', async () => {
  const bytes = await fixture('documento.pdf');
  let calls = 0;
  const result = await readTicketAttachment(attachment('application/pdf', 'doc.pdf'), message, async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    if (calls === 1) return new Response(null, { status: 404 });
    assert.ok(body.message.message.audioMessage);
    return Response.json({ base64: bytes.toString('base64') });
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.bytes, bytes);
});
