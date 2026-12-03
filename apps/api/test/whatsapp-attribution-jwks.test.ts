import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { hasValidWhatsAppAttributionEd25519Signature, SiteAttributionJwksClient } from '../src/lib/whatsapp-attribution-jwks.js';

const url = 'https://sermst.com.br/.well-known/chatflow-attribution-jwks.json';
const timestamp = '1796300000';
const body = Buffer.from('{"event":"whatsapp_click"}', 'utf8');

function createTestJwk() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const exported = publicKey.export({ format: 'jwk' });
  const publicBytes = Buffer.from(exported.x!, 'base64url');
  const kid = createHash('sha256').update(publicBytes).digest('hex').slice(0, 32);
  return {
    privateKey,
    jwk: {
      alg: 'EdDSA' as const,
      crv: 'Ed25519' as const,
      kid,
      kty: 'OKP' as const,
      use: 'sig' as const,
      x: exported.x!,
    },
  };
}

function signatureFor(privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], signedBody = body) {
  return `v2=${sign(null, Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), signedBody]), privateKey).toString('base64url')}`;
}

function responseFor(keys: unknown) {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('discovers a rotated Site key by kid without changing ChatFlow configuration', async () => {
  const first = createTestJwk();
  const rotated = createTestJwk();
  let publishedKeys: unknown[] = [first.jwk];
  let now = 10_000;
  let fetchCount = 0;
  const client = new SiteAttributionJwksClient({
    now: () => now,
    cacheTtlMs: 60_000,
    maxStaleMs: 15 * 60_000,
    unknownKeyRefreshIntervalMs: 0,
    fetchImpl: async () => {
      fetchCount += 1;
      return responseFor(publishedKeys);
    },
  });

  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(first.privateKey), first.jwk.kid, timestamp, body, url, client),
    true,
  );
  assert.equal(fetchCount, 1);

  publishedKeys = [rotated.jwk, first.jwk];
  now += 1;
  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(rotated.privateKey), rotated.jwk.kid, timestamp, body, url, client),
    true,
  );
  assert.equal(fetchCount, 2);

  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(first.privateKey), first.jwk.kid, timestamp, body, url, client),
    true,
  );
});

test('shares one JWKS refresh across concurrent requests for a rotated key', async () => {
  const first = createTestJwk();
  const rotated = createTestJwk();
  let publishedKeys: unknown[] = [first.jwk];
  let now = 10_000;
  let fetchCount = 0;
  let releaseRefresh: (() => void) | undefined;
  let signalRefreshStarted: (() => void) | undefined;
  let refreshGate: Promise<void> | null = null;
  const refreshStarted = new Promise<void>((resolve) => {
    signalRefreshStarted = resolve;
  });
  const client = new SiteAttributionJwksClient({
    now: () => now,
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 2 && refreshGate) {
        signalRefreshStarted?.();
        await refreshGate;
      }
      return responseFor(publishedKeys);
    },
  });

  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(first.privateKey), first.jwk.kid, timestamp, body, url, client),
    true,
  );
  assert.equal(fetchCount, 1);

  publishedKeys = [rotated.jwk, first.jwk];
  now += 3_000;
  refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });

  const pending = Promise.all(Array.from({ length: 4 }, () => (
    hasValidWhatsAppAttributionEd25519Signature(signatureFor(rotated.privateKey), rotated.jwk.kid, timestamp, body, url, client)
  )));
  await refreshStarted;
  releaseRefresh?.();

  assert.deepEqual(await pending, [true, true, true, true]);
  assert.equal(fetchCount, 2);
});

test('rejects altered bodies, unknown kids, malformed signatures, and invalid JWKS documents', async () => {
  const key = createTestJwk();
  let publishedKeys: unknown[] = [key.jwk];
  const client = new SiteAttributionJwksClient({
    now: () => 10_000,
    unknownKeyRefreshIntervalMs: 0,
    fetchImpl: async () => responseFor(publishedKeys),
  });

  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(key.privateKey), key.jwk.kid, timestamp, Buffer.from('changed'), url, client),
    false,
  );
  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature('v2=bad', key.jwk.kid, timestamp, body, url, client),
    false,
  );
  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(key.privateKey), '0'.repeat(32), timestamp, body, url, client),
    false,
  );

  publishedKeys = [{ ...key.jwk, d: 'private-material-must-never-be-published' }];
  const invalidClient = new SiteAttributionJwksClient({
    now: () => 20_000,
    unknownKeyRefreshIntervalMs: 0,
    fetchImpl: async () => responseFor(publishedKeys),
  });
  assert.equal(
    await hasValidWhatsAppAttributionEd25519Signature(signatureFor(key.privateKey), key.jwk.kid, timestamp, body, url, invalidClient),
    false,
  );
});

