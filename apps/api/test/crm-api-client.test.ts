import assert from 'node:assert/strict';
import test from 'node:test';
import { CrmApiClient, CrmApiError } from '../src/lib/crm-api-client.js';

test('lists CRM pages with the incremental cursor and bearer token', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl: URL | null = null;
  let authorization: string | null = null;

  globalThis.fetch = (async (input, init) => {
    requestedUrl = new URL(String(input));
    authorization = new Headers(init?.headers).get('authorization');
    return new Response(JSON.stringify({
      items: [{ id: 'contact-1', name: 'Ana' }],
      nextCursor: 'cursor-next',
      hasMore: true,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const client = new CrmApiClient('https://crm.example.test', 'crm-secret');
    const page = await client.listPage('contacts', {
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2026-12-09T00:00:00.000Z'),
      cursor: 'cursor-current',
    });

    assert.equal(requestedUrl?.pathname, '/api/v1/contacts');
    assert.equal(requestedUrl?.searchParams.get('pageSize'), '100');
    assert.equal(requestedUrl?.searchParams.get('updatedAtFrom'), '2026-12-01T00:00:00.000Z');
    assert.equal(requestedUrl?.searchParams.get('updatedAtTo'), '2026-12-09T00:00:00.000Z');
    assert.equal(requestedUrl?.searchParams.get('cursor'), 'cursor-current');
    assert.equal(authorization, 'Bearer crm-secret');
    assert.deepEqual(page, {
      items: [{ id: 'contact-1', name: 'Ana' }],
      nextCursor: 'cursor-next',
      hasMore: true,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sends idempotency keys on creates and ETags on updates', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string | undefined; headers: Headers; body: string | null }> = [];

  globalThis.fetch = (async (_input, init) => {
    requests.push({
      method: init?.method,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return new Response(JSON.stringify({ id: 'company-1', name: 'SERMST' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"revision-2"' },
    });
  }) as typeof fetch;

  try {
    const client = new CrmApiClient('https://crm.example.test/', 'crm-secret');
    await client.createRecord('companies', { name: 'SERMST' }, 'chatflow-company:local-1');
    await client.patchRecord('companies', 'company-1', { name: 'SERMST SST' }, '"revision-1"');

    assert.equal(requests[0]?.method, 'POST');
    assert.equal(requests[0]?.headers.get('idempotency-key'), 'chatflow-company:local-1');
    assert.deepEqual(JSON.parse(requests[0]?.body ?? '{}'), { name: 'SERMST' });
    assert.equal(requests[1]?.method, 'PATCH');
    assert.equal(requests[1]?.headers.get('if-match'), '"revision-1"');
    assert.deepEqual(JSON.parse(requests[1]?.body ?? '{}'), { name: 'SERMST SST' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('surfaces a CRM ETag conflict as a typed API error', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('version conflict', { status: 412 })) as typeof fetch;

  try {
    const client = new CrmApiClient('https://crm.example.test', 'crm-secret');
    await assert.rejects(
      client.patchRecord('contacts', 'contact-1', { name: 'Ana' }, '"stale"'),
      (error: unknown) => error instanceof CrmApiError && error.statusCode === 412,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
