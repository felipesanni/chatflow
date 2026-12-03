import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

const MAX_JWKS_BYTES = 16_384;
const MAX_JWKS_KEYS = 8;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_MAX_STALE_MS = 15 * 60_000;
const DEFAULT_UNKNOWN_KEY_REFRESH_INTERVAL_MS = 2_000;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

type Ed25519Jwk = {
  alg: 'EdDSA';
  crv: 'Ed25519';
  kid: string;
  kty: 'OKP';
  use: 'sig';
  x: string;
};

type JwksDocument = { keys: Ed25519Jwk[] };

type JwksFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJwks(raw: string): Map<string, KeyObject> | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_JWKS_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.keys) || parsed.keys.length === 0 || parsed.keys.length > MAX_JWKS_KEYS) {
    return null;
  }

  const keys = new Map<string, KeyObject>();
  for (const value of parsed.keys) {
    if (
      !isRecord(value)
      || value.kty !== 'OKP'
      || value.crv !== 'Ed25519'
      || value.alg !== 'EdDSA'
      || value.use !== 'sig'
      || typeof value.kid !== 'string'
      || !/^[0-9a-f]{32}$/u.test(value.kid)
      || typeof value.x !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/u.test(value.x)
      || Object.keys(value).some((key) => !['kty', 'crv', 'alg', 'use', 'kid', 'x'].includes(key))
      || keys.has(value.kid)
    ) {
      return null;
    }

    const publicBytes = Buffer.from(value.x, 'base64url');
    if (publicBytes.byteLength !== 32) return null;

    const derivedKeyId = createHash('sha256').update(publicBytes).digest('hex').slice(0, 32);
    if (derivedKeyId !== value.kid) return null;

    try {
      const publicKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, publicBytes]),
        format: 'der',
        type: 'spki',
      });
      if (publicKey.asymmetricKeyType !== 'ed25519') return null;
      keys.set(value.kid, publicKey);
    } catch {
      return null;
    }
  }

  return keys;
}

/**
 * Resolves the Site's published Ed25519 keys. Unknown key IDs trigger a bounded
 * refresh, allowing a Site key rotation to work without changing ChatFlow env.
 */
export class SiteAttributionJwksClient {
  private keys = new Map<string, KeyObject>();
  private freshUntil = 0;
  private staleUntil = 0;
  private lastUnknownKeyRefreshAt = 0;
  private refreshPromise: Promise<void> | null = null;

  constructor(
    private readonly options: {
      fetchImpl?: JwksFetch;
      now?: () => number;
      cacheTtlMs?: number;
      maxStaleMs?: number;
      unknownKeyRefreshIntervalMs?: number;
    } = {},
  ) {}

  async resolvePublicKey(url: string, keyId: string): Promise<KeyObject | null> {
    if (!/^[0-9a-f]{32}$/u.test(keyId)) return null;

    const now = this.now();
    const knownKey = this.keys.get(keyId);
    if (knownKey && now < this.freshUntil) return knownKey;

    if (knownKey && now < this.staleUntil) {
      void this.refresh(url, false).catch(() => undefined);
      return knownKey;
    }

    if (!knownKey) {
      // Requests that arrive while a rotation refresh is in flight should
      // share it; returning null here would reject concurrent first events.
      if (this.refreshPromise) {
        await this.refreshPromise.catch(() => undefined);
        return this.keys.get(keyId) ?? null;
      }

      const interval = this.options.unknownKeyRefreshIntervalMs ?? DEFAULT_UNKNOWN_KEY_REFRESH_INTERVAL_MS;
      if (now - this.lastUnknownKeyRefreshAt < interval) return null;
      this.lastUnknownKeyRefreshAt = now;
    }

    await this.refresh(url, !knownKey);
    return this.keys.get(keyId) ?? null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async refresh(url: string, force: boolean): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;

    const now = this.now();
    if (!force && now < this.freshUntil) return;

    this.refreshPromise = this.fetchAndCache(url);
    try {
      await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  private async fetchAndCache(url: string): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`JWKS endpoint returned HTTP ${response.status}.`);

    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') throw new Error('JWKS endpoint returned a non-JSON response.');

    const raw = await response.text();
    const nextKeys = parseJwks(raw);
    if (!nextKeys) throw new Error('JWKS document is invalid.');

    const now = this.now();
    this.keys = nextKeys;
    this.freshUntil = now + (this.options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.staleUntil = now + (this.options.maxStaleMs ?? DEFAULT_MAX_STALE_MS);
  }
}

const defaultJwksClient = new SiteAttributionJwksClient();

export async function hasValidWhatsAppAttributionEd25519Signature(
  signatureHeader: string | undefined,
  keyId: string | undefined,
  timestamp: string,
  rawBody: Buffer,
  jwksUrl: string,
  client = defaultJwksClient,
): Promise<boolean> {
  const match = typeof signatureHeader === 'string'
    ? /^v2=([A-Za-z0-9_-]{86})$/u.exec(signatureHeader)
    : null;
  if (!match || typeof keyId !== 'string') return false;

  const signature = Buffer.from(match[1], 'base64url');
  if (signature.byteLength !== 64) return false;

  let publicKey: KeyObject | null;
  try {
    publicKey = await client.resolvePublicKey(jwksUrl, keyId);
  } catch {
    return false;
  }
  if (!publicKey) return false;

  try {
    return verify(
      null,
      Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]),
      publicKey,
      signature,
    );
  } catch {
    return false;
  }
}

