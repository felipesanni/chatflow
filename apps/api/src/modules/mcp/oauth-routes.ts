import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { loadEnv } from '../../config/env.js';
import { describeUserAccessRestriction } from '../../lib/auth-guard.js';
import { buildApiAccessTokenPrefix, hashApiAccessToken } from '../../lib/api-access-tokens.js';
import {
  createOAuthSecret,
  formatMcpOAuthScope,
  hashOAuthSecret,
  MCP_OAUTH_SCOPES,
  parseMcpOAuthScope,
  readSignedMcpOAuthAuthorizationRequest,
  resolveMcpOAuthUrls,
  signMcpOAuthAuthorizationRequest,
  type McpOAuthAuthorizationRequest,
  type McpOAuthScope,
} from '../../lib/mcp-oauth.js';
import { getSessionFromRequest, setSessionCookie } from '../../lib/session.js';
import { resolvePermissions } from '../../lib/permissions.js';

const env = loadEnv();
const AUTHORIZATION_CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_AUTHORIZATION_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const registrationSchema = z.object({
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().url()).min(1).max(20),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
});

type OAuthUser = {
  id: string;
  email: string;
  role: 'admin' | 'agent';
  permissions: unknown;
  status: 'active' | 'inactive';
  accessStartTime: string | null;
  accessEndTime: string | null;
  agent: {
    id: string;
    name: string;
    isBotAgent: boolean;
    queueLinks: Array<{ queueId: string }>;
  } | null;
};

type OAuthUserContext = {
  user: OAuthUser;
  permissions: ReturnType<typeof resolvePermissions>;
  queues: Array<{ id: string; name: string }>;
  agents: Array<{ id: string; name: string }>;
  instances: Array<{ id: string; name: string }>;
};

class OAuthRouteError extends Error {
  constructor(readonly oauthCode: string, message: string, readonly statusCode = 400) {
    super(message);
  }
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function oauthError(reply: FastifyReply, statusCode: number, error: string, description: string) {
  return reply
    .header('cache-control', 'no-store')
    .header('pragma', 'no-cache')
    .code(statusCode)
    .send({ error, error_description: description });
}

function htmlPage(reply: FastifyReply, title: string, content: string, statusCode = 200) {
  return reply
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer')
    .code(statusCode)
    .type('text/html; charset=utf-8')
    .send(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} · ChatFlow</title>
  <style>
    *{box-sizing:border-box}body{margin:0;background:#f1f5f9;color:#172033;font:15px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    main{max-width:760px;margin:40px auto;padding:0 16px}.card{background:#fff;border:1px solid #dce3ec;border-radius:20px;padding:28px;box-shadow:0 12px 32px #17203310}
    h1{font-size:24px;line-height:1.2;margin:0 0 8px}h2{font-size:15px;margin:22px 0 8px}.muted{color:#64748b}.client{font-weight:650;color:#084484}
    .box{border:1px solid #e2e8f0;border-radius:14px;padding:14px;margin-top:14px}.choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}
    label.choice{display:flex;align-items:flex-start;gap:9px;padding:10px;border:1px solid #e2e8f0;border-radius:11px;background:#fff;cursor:pointer;font-size:13px}
    label.choice input{margin-top:3px;accent-color:#084484}.scroll{max-height:210px;overflow:auto}.buttons{display:flex;gap:10px;justify-content:flex-end;margin-top:22px;flex-wrap:wrap}
    button{border:0;border-radius:11px;padding:11px 18px;font:600 14px system-ui;cursor:pointer}.primary{background:#084484;color:#fff}.secondary{background:#eef2f7;color:#334155}
    .warning{background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:12px;color:#9a3412;font-size:13px;margin-top:14px}
    @media(max-width:600px){main{margin:16px auto}.card{padding:20px}}
  </style>
</head>
<body><main><section class="card">${content}</section></main></body>
</html>`);
}

function queryValue(query: Record<string, unknown>, key: string) {
  const value = query[key];
  return Array.isArray(value) ? (typeof value[0] === 'string' ? value[0] : undefined) : typeof value === 'string' ? value : undefined;
}

function bodyValue(body: unknown, key: string) {
  if (!body || typeof body !== 'object') return undefined;
  const value = (body as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.find((item) => typeof item === 'string') as string | undefined : typeof value === 'string' ? value : undefined;
}

function bodyValues(body: unknown, key: string) {
  if (!body || typeof body !== 'object') return [];
  const value = (body as Record<string, unknown>)[key];
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string');
}

function isRedirectUriAllowed(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function getClientRedirectUris(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function addOAuthResponse(uri: string, values: Record<string, string>) {
  const target = new URL(uri);
  for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value);
  return target.toString();
}

function redirectOAuthError(
  reply: FastifyReply,
  request: McpOAuthAuthorizationRequest,
  urls: ReturnType<typeof resolveMcpOAuthUrls>,
  error: string,
  description: string,
) {
  return reply.code(303).redirect(addOAuthResponse(request.redirectUri, {
    error,
    error_description: description,
    state: request.state,
    iss: urls.issuer,
  }));
}

async function loadOAuthUserContext(app: FastifyInstance, request: FastifyRequest): Promise<OAuthUserContext | null> {
  const session = getSessionFromRequest(request, env.SESSION_SECRET);
  if (!session) return null;

  const user = await app.prisma.user.findUnique({
    where: { id: session.userId },
    include: { agent: { include: { queueLinks: { select: { queueId: true } } } } },
  }) as OAuthUser | null;

  if (!user || user.agent?.isBotAgent || describeUserAccessRestriction(user)) return null;

  const permissions = resolvePermissions(user.role, user.permissions as never);
  if (!permissions['tickets.view']) return null;

  const [allQueues, allAgents, allInstances] = await Promise.all([
    app.prisma.queue.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    app.prisma.agent.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    app.prisma.whatsAppInstance.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);

  const ownQueueIds = user.agent?.queueLinks.map((item) => item.queueId) ?? [];
  const queues = permissions['tickets.viewAll'] ? allQueues : allQueues.filter((item) => ownQueueIds.includes(item.id));
  const agents = permissions['tickets.viewAll'] || permissions['tickets.viewOthers']
    ? allAgents
    : allAgents.filter((item) => item.id === user.id);

  return { user, permissions, queues, agents, instances: permissions['channels.view'] ? allInstances : [] };
}

function renderScopeOption(name: string, label: string, description: string, checked: boolean, disabled = false) {
  return `<label class="choice"><input type="checkbox" name="${name}" value="on"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}><span><strong>${escapeHtml(label)}</strong><br><span class="muted">${escapeHtml(description)}</span></span></label>`;
}

function renderResourceOptions(name: string, title: string, options: Array<{ id: string; name: string }>) {
  const rows = options.map((option) => `<label class="choice"><input type="checkbox" name="${name}" value="${escapeHtml(option.id)}" checked><span>${escapeHtml(option.name)}</span></label>`).join('');
  return `<div class="box"><h2>${escapeHtml(title)}</h2><div class="choices scroll">${rows || '<p class="muted">Nenhum item disponível.</p>'}</div><p class="muted">Todos estão selecionados inicialmente. Desmarque os itens que este cliente não deve acessar.</p></div>`;
}

function renderConsentPage(
  request: McpOAuthAuthorizationRequest,
  pending: string,
  clientName: string,
  user: OAuthUser,
  context: OAuthUserContext,
  decisionUrl: string,
) {
  const canWrite = request.scope.includes('mcp:write')
    && (context.permissions['tickets.reply'] || context.permissions['tickets.transfer']);
  const canMerge = request.scope.includes('mcp:merge') && context.permissions['tickets.merge'];
  const requestedDescription = request.scope.map((scope) => scope === 'mcp:read'
    ? 'consultar dados'
    : scope === 'mcp:write'
      ? 'responder, enviar e transferir'
      : 'mesclar tickets').join(', ');

  const content = `<h1>Autorizar conexão com o ChatFlow</h1>
    <p class="muted"><span class="client">${escapeHtml(clientName)}</span> quer acessar sua conta para ${escapeHtml(requestedDescription || 'consultar dados')}.</p>
    <div class="box"><strong>Conta conectada</strong><div class="muted">${escapeHtml(user.agent?.name ?? user.email)} · ${escapeHtml(user.email)}</div></div>
    <form method="post" action="${escapeHtml(decisionUrl)}">
      <input type="hidden" name="pending" value="${escapeHtml(pending)}">
      <h2>O que esta conexão poderá fazer?</h2>
      <div class="choices">
        ${renderScopeOption('allowRead', 'Consultar tickets e mensagens', 'Necessário para usar o MCP.', true, true)}
        ${request.scope.includes('mcp:write') ? renderScopeOption('allowWrite', 'Responder, enviar e transferir', 'Inclui ações de escrita que sua conta já pode executar.', false, !canWrite) : '<div class="box muted">O cliente não solicitou permissão para enviar ou transferir.</div>'}
        ${request.scope.includes('mcp:merge') ? renderScopeOption('allowMerge', 'Mesclar tickets', 'Permite mesclar tickets individuais do mesmo contato e instância.', false, !canMerge) : '<div class="box muted">O cliente não solicitou permissão para mesclar tickets.</div>'}
      </div>
      ${renderResourceOptions('queueId', 'Filas permitidas', context.queues)}
      ${renderResourceOptions('agentId', 'Agentes permitidos', context.agents)}
      ${renderResourceOptions('instanceId', 'Instâncias permitidas', context.instances)}
      <div class="warning">As permissões deste cliente poderão ser alteradas ou revogadas depois nas configurações de API do ChatFlow.</div>
      <div class="buttons">
        <button class="secondary" type="submit" name="decision" value="deny">Negar</button>
        <button class="primary" type="submit" name="decision" value="approve">Autorizar</button>
      </div>
    </form>`;

  return content;
}

function readAuthorizationRequest(
  query: Record<string, unknown>,
  secret: string,
): McpOAuthAuthorizationRequest | null {
  const pending = queryValue(query, 'pending');
  if (pending) return readSignedMcpOAuthAuthorizationRequest(pending, secret);

  const clientId = queryValue(query, 'client_id');
  const redirectUri = queryValue(query, 'redirect_uri');
  const responseType = queryValue(query, 'response_type');
  const state = queryValue(query, 'state');
  const codeChallenge = queryValue(query, 'code_challenge');
  const codeChallengeMethod = queryValue(query, 'code_challenge_method');
  const scope = parseMcpOAuthScope(queryValue(query, 'scope'));
  const resource = queryValue(query, 'resource') ?? resolveMcpOAuthUrls(env).resource;

  if (
    !clientId || !redirectUri || responseType !== 'code' || !state || state.length > 2048
    || !codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)
    || codeChallengeMethod !== 'S256' || !scope || !resource
  ) return null;

  return {
    clientId,
    redirectUri,
    responseType,
    state,
    codeChallenge,
    codeChallengeMethod,
    scope,
    resource,
    expiresAt: Date.now() + PENDING_AUTHORIZATION_TTL_MS,
  };
}

function validateSelectedIds(body: unknown, field: string, allowed: Array<{ id: string; name: string }>) {
  const selected = bodyValues(body, field);
  const allowedIds = new Set(allowed.map((item) => item.id));
  if (selected.some((id) => !allowedIds.has(id))) {
    throw new OAuthRouteError('invalid_request', 'A seleção contém um item que não está disponível para esta conta.', 400);
  }
  if (allowed.length > 0 && selected.length === 0) {
    throw new OAuthRouteError('invalid_request', 'Selecione ao menos um item em cada grupo ou mantenha os itens marcados.', 400);
  }
  return [...new Set(selected)];
}

function writeTokenResponse(reply: FastifyReply, response: Record<string, unknown>) {
  return reply.header('cache-control', 'no-store').header('pragma', 'no-cache').send(response);
}

function createOAuthAccessToken() {
  return `cf_oauth_${randomBytes(32).toString('base64url')}`;
}

function createOAuthRefreshToken() {
  return `cf_refresh_${randomBytes(48).toString('base64url')}`;
}

function scopeFromPermissions(accessMode: string, canMergeTickets: boolean): McpOAuthScope[] {
  return [
    'mcp:read',
    ...(accessMode === 'read_write' ? ['mcp:write' as const] : []),
    ...(canMergeTickets ? ['mcp:merge' as const] : []),
  ];
}

function getValidUser(user: OAuthUser | null) {
  return Boolean(user && !user.agent?.isBotAgent && !describeUserAccessRestriction(user));
}

export const mcpOAuthRoutes: FastifyPluginAsync = async (app) => {
  const urls = resolveMcpOAuthUrls(env);

  app.post('/oauth/register', async (request, reply) => {
    const parsed = registrationSchema.safeParse(request.body);
    if (!parsed.success) return oauthError(reply, 400, 'invalid_client_metadata', 'Informe um nome de cliente e ao menos uma URL de retorno válida.');

    const body = parsed.data;
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== 'none') {
      return oauthError(reply, 400, 'invalid_client_metadata', 'Este servidor aceita clientes públicos com PKCE.');
    }
    if (body.grant_types && body.grant_types.some((grant) => !['authorization_code', 'refresh_token'].includes(grant))) {
      return oauthError(reply, 400, 'invalid_client_metadata', 'O cliente deve usar Authorization Code com PKCE.');
    }
    if (body.response_types && body.response_types.some((responseType) => responseType !== 'code')) {
      return oauthError(reply, 400, 'invalid_client_metadata', 'O cliente deve usar response_type=code.');
    }
    if (!body.redirect_uris.every(isRedirectUriAllowed)) {
      return oauthError(reply, 400, 'invalid_redirect_uri', 'Use URLs HTTPS ou um endereço local de desenvolvimento, sem fragmentos.');
    }

    const clientId = randomBytes(24).toString('base64url');
    const clientName = body.client_name || 'Cliente MCP';
    await app.prisma.mcpOAuthClient.create({
      data: {
        clientId,
        clientName,
        redirectUris: body.redirect_uris,
      },
    });

    return reply.code(201).send({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: body.redirect_uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: formatMcpOAuthScope([...MCP_OAUTH_SCOPES]),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    });
  });

  app.get('/oauth/authorize', async (request, reply) => {
    const authorizationRequest = readAuthorizationRequest(request.query as Record<string, unknown>, env.SESSION_SECRET);
    if (!authorizationRequest) {
      return htmlPage(reply, 'Solicitação OAuth inválida', '<h1>Solicitação inválida</h1><p class="muted">Volte ao cliente MCP e tente conectar novamente.</p>', 400);
    }

    const client = await app.prisma.mcpOAuthClient.findUnique({ where: { clientId: authorizationRequest.clientId } });
    if (!client || !getClientRedirectUris(client.redirectUris).includes(authorizationRequest.redirectUri)) {
      return htmlPage(reply, 'Cliente OAuth inválido', '<h1>Cliente ou endereço de retorno inválido</h1><p class="muted">A conexão foi interrompida por segurança.</p>', 400);
    }

    if (authorizationRequest.resource !== urls.resource) {
      return redirectOAuthError(reply, authorizationRequest, urls, 'invalid_target', 'O recurso solicitado não é o MCP do ChatFlow.');
    }
    if (!authorizationRequest.scope.includes('mcp:read')) {
      return redirectOAuthError(reply, authorizationRequest, urls, 'invalid_scope', 'O escopo mcp:read é obrigatório.');
    }

    const pending = signMcpOAuthAuthorizationRequest(authorizationRequest, env.SESSION_SECRET);
    const context = await loadOAuthUserContext(app, request);
    if (!context) {
      const loginUrl = new URL('/', urls.webBaseUrl);
      loginUrl.searchParams.set('mcp_oauth_pending', pending);
      return reply.code(302).redirect(loginUrl.toString());
    }

    if (!context.queues.length && !context.permissions['tickets.viewAll']) {
      return htmlPage(reply, 'Acesso indisponível', '<h1>Sem fila acessível</h1><p class="muted">Sua conta não tem uma fila liberada para leitura pelo MCP. Peça ao administrador para revisar suas permissões no ChatFlow.</p>', 403);
    }

    const decisionUrl = `${urls.webBaseUrl}/api-proxy/oauth/authorize/decision`;
    return htmlPage(reply, 'Autorizar MCP', renderConsentPage(
      authorizationRequest,
      pending,
      client.clientName,
      context.user,
      context,
      decisionUrl,
    ));
  });

  app.post('/oauth/authorize/decision', async (request, reply) => {
    const pending = bodyValue(request.body, 'pending');
    const authorizationRequest = pending
      ? readSignedMcpOAuthAuthorizationRequest(pending, env.SESSION_SECRET)
      : null;
    if (!authorizationRequest) {
      return htmlPage(reply, 'Solicitação expirada', '<h1>Esta solicitação expirou</h1><p class="muted">Volte ao cliente MCP e inicie a conexão novamente.</p>', 400);
    }

    const client = await app.prisma.mcpOAuthClient.findUnique({ where: { clientId: authorizationRequest.clientId } });
    if (!client || !getClientRedirectUris(client.redirectUris).includes(authorizationRequest.redirectUri)) {
      return htmlPage(reply, 'Cliente OAuth inválido', '<h1>Cliente ou endereço de retorno inválido</h1>', 400);
    }

    const context = await loadOAuthUserContext(app, request);
    if (!context) {
      return htmlPage(reply, 'Entre novamente', '<h1>Sua sessão expirou</h1><p class="muted">Volte ao cliente MCP e inicie a conexão novamente.</p>', 401);
    }

    if (bodyValue(request.body, 'decision') !== 'approve') {
      return reply.code(303).redirect(addOAuthResponse(authorizationRequest.redirectUri, {
        error: 'access_denied',
        state: authorizationRequest.state,
        iss: urls.issuer,
      }));
    }

    const allowedQueueIds = validateSelectedIds(request.body, 'queueId', context.queues);
    const allowedAgentIds = validateSelectedIds(request.body, 'agentId', context.agents);
    const allowedInstanceIds = validateSelectedIds(request.body, 'instanceId', context.instances);
    const permissions = context.permissions;
    const grantsWrite = bodyValue(request.body, 'allowWrite') === 'on'
      && authorizationRequest.scope.includes('mcp:write')
      && (permissions['tickets.reply'] || permissions['tickets.transfer']);
    const grantsMerge = bodyValue(request.body, 'allowMerge') === 'on'
      && authorizationRequest.scope.includes('mcp:merge')
      && permissions['tickets.merge'];
    const grantedScopes: McpOAuthScope[] = ['mcp:read'];
    if (grantsWrite) grantedScopes.push('mcp:write');
    if (grantsMerge) grantedScopes.push('mcp:merge');

    const authorizationCode = `cf_code_${randomBytes(32).toString('base64url')}`;
    const codeExpiresAt = new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS);
    await app.prisma.mcpOAuthAuthorizationCode.create({
      data: {
        id: randomUUID(),
        codeHash: hashOAuthSecret(authorizationCode),
        clientId: authorizationRequest.clientId,
        userId: context.user.id,
        redirectUri: authorizationRequest.redirectUri,
        codeChallenge: authorizationRequest.codeChallenge,
        codeChallengeMethod: 'S256',
        resource: authorizationRequest.resource,
        scope: formatMcpOAuthScope(grantedScopes),
        accessMode: grantsWrite ? 'read_write' : 'read',
        canMergeTickets: grantsMerge,
        allowedQueueIds,
        allowedAgentIds,
        allowedInstanceIds,
        expiresAt: codeExpiresAt,
      },
    });

    return reply.code(303).redirect(addOAuthResponse(authorizationRequest.redirectUri, {
      code: authorizationCode,
      state: authorizationRequest.state,
      iss: urls.issuer,
    }));
  });

  app.post('/oauth/token', async (request, reply) => {
    const body = request.body;
    const grantType = bodyValue(body, 'grant_type');
    const clientId = bodyValue(body, 'client_id');
    const resource = bodyValue(body, 'resource') ?? urls.resource;
    if (!clientId || resource !== urls.resource) {
      return oauthError(reply, 400, 'invalid_request', 'Informe um cliente válido e o recurso MCP do ChatFlow.');
    }

    const client = await app.prisma.mcpOAuthClient.findUnique({ where: { clientId } });
    if (!client) return oauthError(reply, 401, 'invalid_client', 'Cliente OAuth não encontrado.');

    if (grantType === 'authorization_code') {
      const code = bodyValue(body, 'code');
      const redirectUri = bodyValue(body, 'redirect_uri');
      const verifier = bodyValue(body, 'code_verifier');
      if (!code || !redirectUri || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        return oauthError(reply, 400, 'invalid_request', 'Informe o código, o endereço de retorno e o verificador PKCE.');
      }

      const authorizationCode = await app.prisma.mcpOAuthAuthorizationCode.findUnique({
        where: { codeHash: hashOAuthSecret(code) },
      });
      if (
        !authorizationCode
        || authorizationCode.clientId !== clientId
        || authorizationCode.redirectUri !== redirectUri
        || authorizationCode.resource !== resource
        || authorizationCode.codeChallengeMethod !== 'S256'
        || authorizationCode.expiresAt.getTime() <= Date.now()
        || authorizationCode.consumedAt
      ) return oauthError(reply, 400, 'invalid_grant', 'O código expirou, já foi usado ou não corresponde a este cliente.');

      const calculatedChallenge = createHash('sha256').update(verifier).digest('base64url');
      if (calculatedChallenge !== authorizationCode.codeChallenge) {
        return oauthError(reply, 400, 'invalid_grant', 'O verificador PKCE não corresponde à autorização.');
      }

      const owner = await app.prisma.user.findUnique({ where: { id: authorizationCode.userId } }) as OAuthUser | null;
      if (!getValidUser(owner)) return oauthError(reply, 400, 'invalid_grant', 'A conta que autorizou esta conexão não está ativa.');

      const accessToken = createOAuthAccessToken();
      const refreshToken = createOAuthRefreshToken();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS);
      const refreshTokenExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);

      try {
        await app.prisma.$transaction(async (tx) => {
          const claimed = await tx.mcpOAuthAuthorizationCode.updateMany({
            where: { id: authorizationCode.id, consumedAt: null, expiresAt: { gt: now } },
            data: { consumedAt: now },
          });
          if (claimed.count !== 1) throw new OAuthRouteError('invalid_grant', 'O código já foi utilizado ou expirou.');

          await tx.apiAccessToken.create({
            data: {
              id: randomUUID(),
              name: client.clientName,
              tokenHash: hashApiAccessToken(accessToken),
              tokenPrefix: buildApiAccessTokenPrefix(accessToken),
              authType: 'oauth',
              oauthClientId: client.clientId,
              oauthClientName: client.clientName,
              expiresAt,
              refreshTokenHash: hashOAuthSecret(refreshToken),
              refreshTokenExpiresAt,
              accessMode: authorizationCode.accessMode,
              canMergeTickets: authorizationCode.canMergeTickets,
              allowedQueueIds: authorizationCode.allowedQueueIds,
              allowedAgentIds: authorizationCode.allowedAgentIds,
              allowedInstanceIds: authorizationCode.allowedInstanceIds,
              createdByUserId: authorizationCode.userId,
            },
          });
        });
      } catch (error) {
        if (error instanceof OAuthRouteError) return oauthError(reply, 400, error.oauthCode, error.message);
        throw error;
      }

      return writeTokenResponse(reply, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: authorizationCode.scope,
        resource,
      });
    }

    if (grantType === 'refresh_token') {
      const refreshToken = bodyValue(body, 'refresh_token');
      if (!refreshToken) return oauthError(reply, 400, 'invalid_request', 'Informe o refresh token.');

      const current = await app.prisma.apiAccessToken.findUnique({
        where: { refreshTokenHash: hashOAuthSecret(refreshToken) },
      });
      if (
        !current
        || current.authType !== 'oauth'
        || current.oauthClientId !== clientId
        || !current.isActive
        || !current.refreshTokenExpiresAt
        || current.refreshTokenExpiresAt.getTime() <= Date.now()
      ) return oauthError(reply, 400, 'invalid_grant', 'O refresh token expirou, foi revogado ou não corresponde a este cliente.');

      const owner = current.createdByUserId
        ? await app.prisma.user.findUnique({ where: { id: current.createdByUserId } }) as OAuthUser | null
        : null;
      if (!getValidUser(owner)) return oauthError(reply, 400, 'invalid_grant', 'A conta que autorizou esta conexão não está ativa.');

      const accessToken = createOAuthAccessToken();
      const nextRefreshToken = createOAuthRefreshToken();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS);
      const refreshTokenExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
      const rotated = await app.prisma.apiAccessToken.updateMany({
        where: {
          id: current.id,
          refreshTokenHash: hashOAuthSecret(refreshToken),
          isActive: true,
          refreshTokenExpiresAt: { gt: now },
        },
        data: {
          tokenHash: hashApiAccessToken(accessToken),
          tokenPrefix: buildApiAccessTokenPrefix(accessToken),
          expiresAt,
          refreshTokenHash: hashOAuthSecret(nextRefreshToken),
          refreshTokenExpiresAt,
          lastUsedAt: now,
        },
      });
      if (rotated.count !== 1) return oauthError(reply, 400, 'invalid_grant', 'O refresh token já foi utilizado.');

      return writeTokenResponse(reply, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
        refresh_token: nextRefreshToken,
        scope: formatMcpOAuthScope(scopeFromPermissions(current.accessMode, current.canMergeTickets)),
        resource,
      });
    }

    return oauthError(reply, 400, 'unsupported_grant_type', 'Use authorization_code ou refresh_token.');
  });

  app.post('/oauth/revoke', async (request, reply) => {
    const body = request.body;
    const token = bodyValue(body, 'token');
    const clientId = bodyValue(body, 'client_id');
    if (token) {
      const tokenHash = hashApiAccessToken(token);
      const refreshHash = hashOAuthSecret(token);
      const current = await app.prisma.apiAccessToken.findFirst({
        where: {
          authType: 'oauth',
          ...(clientId ? { oauthClientId: clientId } : {}),
          OR: [{ tokenHash }, { refreshTokenHash: refreshHash }],
        },
        select: { id: true },
      });
      if (current) {
        await app.prisma.apiAccessToken.update({
          where: { id: current.id },
          data: { isActive: false, expiresAt: new Date(0), refreshTokenHash: null, refreshTokenExpiresAt: new Date(0) },
        });
      }
    }
    return reply.header('cache-control', 'no-store').code(200).send({});
  });
};

export const mcpOAuthMetadataRoutes: FastifyPluginAsync = async (app) => {
  const urls = resolveMcpOAuthUrls(env);
  const authorizationServerMetadata = {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorizationEndpoint,
    token_endpoint: urls.tokenEndpoint,
    registration_endpoint: urls.registrationEndpoint,
    revocation_endpoint: urls.revocationEndpoint,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...MCP_OAUTH_SCOPES],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: false,
  };
  const protectedResourceMetadata = {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: [...MCP_OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
  };

  const sendMetadata = (reply: FastifyReply, body: unknown) => reply
    .header('cache-control', 'public, max-age=300')
    .header('access-control-allow-origin', '*')
    .header('access-control-allow-methods', 'GET, OPTIONS')
    .header('access-control-allow-headers', 'Content-Type, Authorization')
    .send(body);

  app.get('/.well-known/oauth-authorization-server', async (_request, reply) => sendMetadata(reply, authorizationServerMetadata));
  app.options('/.well-known/oauth-authorization-server', async (_request, reply) => reply.code(204)
    .header('access-control-allow-origin', '*')
    .header('access-control-allow-methods', 'GET, OPTIONS')
    .header('access-control-allow-headers', 'Content-Type, Authorization')
    .send());
  app.get('/.well-known/oauth-protected-resource/api/mcp', async (_request, reply) => sendMetadata(reply, protectedResourceMetadata));
  app.options('/.well-known/oauth-protected-resource/api/mcp', async (_request, reply) => reply.code(204)
    .header('access-control-allow-origin', '*')
    .header('access-control-allow-methods', 'GET, OPTIONS')
    .header('access-control-allow-headers', 'Content-Type, Authorization')
    .send());
};
