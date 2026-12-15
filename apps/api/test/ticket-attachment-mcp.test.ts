import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import Fastify from 'fastify';
import sensible from '@fastify/sensible';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';
process.env.SESSION_SECRET ??= 'test-session-secret';
process.env.WEB_APP_URL ??= 'https://web.example.test';
process.env.API_PUBLIC_URL = 'https://api.example.test';

const { mcpRoutes } = await import('../src/modules/mcp/routes.js');
const { externalRoutes } = await import('../src/modules/external/routes.js');
const { encryptSecret } = await import('../src/lib/secrets.js');
const { createAttachmentDownloadGrant, readAttachmentDownloadGrant, ATTACHMENT_DOWNLOAD_TTL_SECONDS } = await import('../src/lib/ticket-attachment-download.js');

const ticketId = '10000000-0000-4000-8000-000000000001';
const otherTicketId = '10000000-0000-4000-8000-000000000002';
const instanceId = '20000000-0000-4000-8000-000000000001';
const otherInstanceId = '20000000-0000-4000-8000-000000000002';
const attachmentId = '30000000-0000-4000-8000-000000000001';
const tokenId = '40000000-0000-4000-8000-000000000001';

function parseRpc(body: string) {
  const data = body.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : body);
}

test('MCP read token returns real attachment bytes and enforces ticket and instance scope', async () => {
  const app = Fastify();
  await app.register(sensible);
  let fixtureName = 'audio.ogg';
  let mimeType = 'audio/ogg';
  let requestedProvider = 0;
  const token = {
    id: tokenId, isActive: true, expiresAt: null, accessMode: 'read', authType: 'api_key',
    canMergeTickets: false, allowedQueueIds: [], allowedAgentIds: [], allowedInstanceIds: [instanceId],
  };
  const ticket = {
    currentAgentId: null, currentQueueId: null, whatsappInstanceId: instanceId,
    status: 'closed', externalChatId: '123@c.us', isGroup: false,
    whatsappInstance: {
      baseUrl: 'https://evolution.example.test', evolutionInstanceName: 'instance',
      apiKeyEncrypted: encryptSecret('provider-secret', process.env.SESSION_SECRET!),
    },
  };
  app.decorate('prisma', {
    apiAccessToken: { findUnique: async ({ where }: any) => where.tokenHash || where.id === tokenId ? token : null, update: async () => ({}) },
    attachment: { findFirst: async ({ where }: any) => {
      if (where.id !== attachmentId || ![ticketId, otherTicketId].includes(where.message.ticketId)) return null;
      return {
        fileName: fixtureName, mimeType, sizeBytes: null, storageKey: 'https://mmg.whatsapp.net/encrypted.enc', publicUrl: null,
        message: {
          externalMessageId: 'provider-message', direction: 'inbound', rawPayload: null,
          ticket: { ...ticket, whatsappInstanceId: where.message.ticketId === otherTicketId ? otherInstanceId : instanceId },
        },
      };
    } },
  } as any);
  await app.register(externalRoutes, { prefix: '/api' });
  await app.register(mcpRoutes, { prefix: '/api' });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url, init) => {
    requestedProvider++;
    assert.equal(String(url), 'https://evolution.example.test/chat/getBase64FromMediaMessage/instance');
    assert.equal(new Headers(init?.headers).get('apikey'), 'provider-secret');
    const bytes = await readFile(new URL(`./fixtures/attachments/${fixtureName}`, import.meta.url));
    return Response.json({ base64: bytes.toString('base64'), mimetype: mimeType });
  }) as typeof fetch;
  const rpc = async (method: string, params: unknown) => {
    const response = await app.inject({
      method: 'POST', url: '/api/mcp',
      headers: { authorization: 'Bearer read-only-token', accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    assert.equal(response.statusCode, 200, response.body);
    return parseRpc(response.body);
  };
  try {
    const tools = await rpc('tools/list', {});
    const tool = tools.result.tools.find((item: any) => item.name === 'get_ticket_attachment');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tools.result.tools.some((item: any) => item.name === 'send_message'), false);
    for (const [name, mime] of [
      ['audio.ogg', 'audio/ogg'], ['imagem.jpg', 'image/jpeg'],
      ['imagem.png', 'image/png'], ['documento.pdf', 'application/pdf'],
    ]) {
      fixtureName = name;
      mimeType = mime;
      const result = await rpc('tools/call', { name: 'get_ticket_attachment', arguments: { ticketId, attachmentId } });
      const [text, file] = result.result.content;
      const metadata = JSON.parse(text.text);
      const expected = await readFile(new URL(`./fixtures/attachments/${name}`, import.meta.url));
      assert.deepEqual(metadata, { ticketId, attachmentId, fileName: name, mimeType: mime, sizeBytes: expected.length });
      assert.deepEqual(Buffer.from(file.data ?? file.resource.blob, 'base64'), expected);
      assert.equal(JSON.stringify(result).includes('provider-secret'), false);
      assert.equal(JSON.stringify(result).includes('mmg.whatsapp.net'), false);
    }
    const before = requestedProvider;
    const denied = await rpc('tools/call', { name: 'get_ticket_attachment', arguments: { ticketId: otherTicketId, attachmentId } });
    assert.equal(denied.result.isError, true);
    assert.equal(JSON.parse(denied.result.content[0].text).code, 'attachment_forbidden');
    const missing = await rpc('tools/call', {
      name: 'get_ticket_attachment', arguments: { ticketId, attachmentId: '30000000-0000-4000-8000-000000000099' },
    });
    assert.equal(JSON.parse(missing.result.content[0].text).code, 'attachment_not_found');
    assert.equal(requestedProvider, before);
    const unauthenticated = await app.inject({ method: 'GET', url: `/api/external/tickets/${ticketId}/attachments/${attachmentId}` });
    assert.equal(unauthenticated.statusCode, 401);

    fixtureName = 'audio.ogg';
    mimeType = 'audio/ogg';
    const linkResult = await rpc('tools/call', { name: 'get_ticket_attachment', arguments: { ticketId, attachmentId, delivery: 'url' } });
    const link = JSON.parse(linkResult.result.content[0].text);
    assert.equal(link.expiresInSeconds, ATTACHMENT_DOWNLOAD_TTL_SECONDS);
    assert.equal(new URL(link.url).origin, 'https://api.example.test');
    assert.equal(JSON.stringify(link).includes('provider-secret'), false);
    assert.equal(JSON.stringify(link).includes('read-only-token'), false);
    const path = new URL(link.url).pathname;
    const expected = await readFile(new URL('./fixtures/attachments/audio.ogg', import.meta.url));
    const download = await app.inject({ method: 'GET', url: path });
    assert.equal(download.statusCode, 200);
    assert.match(String(download.headers['content-type']), /^audio\/ogg/);
    assert.match(String(download.headers['cache-control']), /no-store/);
    assert.deepEqual(download.rawPayload, expected);
    const partial = await app.inject({ method: 'GET', url: path, headers: { range: 'bytes=0-15' } });
    assert.equal(partial.statusCode, 206);
    assert.deepEqual(partial.rawPayload, expected.subarray(0, 16));
    assert.equal((await app.inject({ method: 'GET', url: path, headers: { range: 'bytes=999999-' } })).statusCode, 416);
    assert.equal((await app.inject({ method: 'GET', url: path.slice(0, -2) + '!!' })).statusCode, 403);
    const expired = createAttachmentDownloadGrant({ ticketId, attachmentId, tokenId }, process.env.SESSION_SECRET!, 1000);
    const expiredPath = `/api/external/attachment-downloads/${expired.value.slice(0, 56)}/${expired.value.slice(56)}`;
    assert.equal((await app.inject({ method: 'GET', url: expiredPath })).statusCode, 410);
    const wrongTicket = await rpc('tools/call', {
      name: 'get_ticket_attachment', arguments: { ticketId, attachmentId: '30000000-0000-4000-8000-000000000099', delivery: 'url' },
    });
    assert.equal(JSON.parse(wrongTicket.result.content[0].text).code, 'attachment_not_found');
    token.isActive = false;
    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
    token.isActive = true;
    token.allowedInstanceIds = [otherInstanceId];
    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 403);
    token.allowedInstanceIds = [instanceId];
    const forbiddenLink = await rpc('tools/call', { name: 'get_ticket_attachment', arguments: { ticketId: otherTicketId, attachmentId, delivery: 'url' } });
    assert.equal(JSON.parse(forbiddenLink.result.content[0].text).code, 'attachment_forbidden');
    mimeType = 'image/jpeg';
    const unsupported = await rpc('tools/call', { name: 'get_ticket_attachment', arguments: { ticketId, attachmentId, delivery: 'url' } });
    assert.equal(JSON.parse(unsupported.result.content[0].text).code, 'attachment_type_unsupported');
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
  }
});

test('download grants expire and cannot be altered or decrypted with another secret', () => {
  const grant = createAttachmentDownloadGrant({ ticketId, attachmentId, tokenId }, 'secret', 1000);
  assert.equal(readAttachmentDownloadGrant(grant.value, 'secret', 1001)?.expired, false);
  assert.equal(readAttachmentDownloadGrant(grant.value, 'secret', grant.expiresAt)?.expired, true);
  assert.equal(readAttachmentDownloadGrant(grant.value, 'different-secret'), null);
  assert.equal(readAttachmentDownloadGrant(grant.value + 'x', 'secret'), null);
});
