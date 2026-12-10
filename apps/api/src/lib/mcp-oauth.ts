import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AppEnv } from '../config/env.js';

export const MCP_OAUTH_SCOPES = ['mcp:read', 'mcp:write', 'mcp:merge'] as const;

export type McpOAuthScope = typeof MCP_OAUTH_SCOPES[number];

export type McpOAuthAuthorizationRequest = {
  clientId: string;
  redirectUri: string;
  responseType: 'code';
  state: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scope: McpOAuthScope[];
  resource: string;
  expiresAt: number;
};

export function resolveApiPublicBaseUrl(env: Pick<AppEnv, 'API_PUBLIC_URL' | 'WEB_APP_URL'>) {
  if (env.API_PUBLIC_URL) {
    return new URL(env.API_PUBLIC_URL).origin;
  }

  const webUrl = new URL(env.WEB_APP_URL);
  const hostname = webUrl.hostname;

  if (hostname.startsWith('chatflow.')) {
    webUrl.hostname = `apiflow.${hostname.slice('chatflow.'.length)}`;
  } else if (hostname.startsWith('web.')) {
    webUrl.hostname = `api.${hostname.slice('web.'.length)}`;
  } else if (hostname.includes('-web.')) {
    webUrl.hostname = hostname.replace('-web.', '-api.');
  }

  return webUrl.origin;
}

export function resolveMcpOAuthUrls(env: Pick<AppEnv, 'API_PUBLIC_URL' | 'WEB_APP_URL'>) {
  const apiBaseUrl = resolveApiPublicBaseUrl(env);
  const webBaseUrl = new URL(env.WEB_APP_URL).origin;
  const resource = `${apiBaseUrl}/api/mcp`;

  return {
    apiBaseUrl,
    webBaseUrl,
    issuer: apiBaseUrl,
    resource,
    resourceMetadataUrl: `${apiBaseUrl}/.well-known/oauth-protected-resource/api/mcp`,
    authorizationEndpoint: `${webBaseUrl}/api-proxy/oauth/authorize`,
    tokenEndpoint: `${apiBaseUrl}/api/oauth/token`,
    registrationEndpoint: `${apiBaseUrl}/api/oauth/register`,
    revocationEndpoint: `${apiBaseUrl}/api/oauth/revoke`,
  };
}

export function hashOAuthSecret(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function createOAuthSecret(prefix: 'cf_oauth_' | 'cf_refresh_' = 'cf_oauth_') {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

export function signMcpOAuthAuthorizationRequest(request: McpOAuthAuthorizationRequest, secret: string) {
  const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function readSignedMcpOAuthAuthorizationRequest(value: string, secret: string): McpOAuthAuthorizationRequest | null {
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;

  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const providedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (providedBuffer.length !== expectedBuffer.length || !timingSafeEqual(providedBuffer, expectedBuffer)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<McpOAuthAuthorizationRequest>;
    if (
      typeof parsed.clientId !== 'string'
      || typeof parsed.redirectUri !== 'string'
      || parsed.responseType !== 'code'
      || typeof parsed.state !== 'string'
      || typeof parsed.codeChallenge !== 'string'
      || parsed.codeChallengeMethod !== 'S256'
      || !Array.isArray(parsed.scope)
      || !parsed.scope.every((scope) => MCP_OAUTH_SCOPES.includes(scope as McpOAuthScope))
      || typeof parsed.resource !== 'string'
      || typeof parsed.expiresAt !== 'number'
      || parsed.expiresAt <= Date.now()
    ) {
      return null;
    }

    return parsed as McpOAuthAuthorizationRequest;
  } catch {
    return null;
  }
}

export function formatMcpOAuthScope(scopes: McpOAuthScope[]) {
  return MCP_OAUTH_SCOPES.filter((scope) => scopes.includes(scope)).join(' ');
}

export function parseMcpOAuthScope(scopeValue: string | undefined): McpOAuthScope[] | null {
  if (!scopeValue?.trim()) return ['mcp:read'];

  const values = [...new Set(scopeValue.trim().split(/\s+/))];
  if (values.some((value) => !MCP_OAUTH_SCOPES.includes(value as McpOAuthScope))) return null;
  return MCP_OAUTH_SCOPES.filter((scope) => values.includes(scope));
}
