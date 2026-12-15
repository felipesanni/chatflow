import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma } from '@prisma/client';
import { describeUserAccessRestriction } from './auth-guard.js';
import { parseBearerToken, hashApiAccessToken } from './api-access-tokens.js';
import { resolvePermissions, type PermissionKey } from './permissions.js';

export type ApiAccessMode = 'read' | 'read_write';

export type ApiTokenRequiredAccess = 'read' | 'write' | 'merge';

export type ApiTokenScope = {
  allowedQueueIds: string[];
  allowedAgentIds: string[];
  allowedInstanceIds: string[];
};

const NO_ACCESS_SCOPE_ID = '__chatflow_no_access__';

function externalPermissionRequired(request: FastifyRequest): PermissionKey | null {
  const pathname = new URL(request.raw.url ?? '/', 'http://chatflow.local').pathname;
  const externalPath = pathname.replace(/^\/api\/external/, '');
  const method = request.method.toUpperCase() === 'HEAD' ? 'GET' : request.method.toUpperCase();

  if (method === 'GET' && (/^\/tickets(?:\/[^/]+\/messages|\/[^/]+\/attachments\/[^/]+(?:\/download-url)?)?$/.test(externalPath) || /^\/attachment-downloads\/[^/]+\/[^/]+$/.test(externalPath) || externalPath === '/messages')) {
    return 'tickets.view';
  }
  if (method === 'GET' && externalPath === '/customers') return 'contacts.view';
  if (method === 'GET' && ['/users', '/queues'].includes(externalPath)) return 'team.view';
  if (method === 'GET' && externalPath === '/instances') return 'channels.view';
  if (method === 'POST' && (/^\/tickets\/[^/]+\/messages$/.test(externalPath) || externalPath === '/messages/send')) {
    return 'tickets.reply';
  }
  if (method === 'POST' && /^\/tickets\/[^/]+\/transfer$/.test(externalPath)) return 'tickets.transfer';
  if (method === 'POST' && externalPath === '/tickets/merge') return 'tickets.merge';
  return null;
}

function oauthScopeForPermission(permission: PermissionKey) {
  if (permission === 'tickets.reply' || permission === 'tickets.transfer') return 'mcp:write';
  if (permission === 'tickets.merge') return 'mcp:merge';
  return 'mcp:read';
}

export function buildApiTokenTicketScopeWhere(accessToken: ApiTokenScope): Prisma.TicketWhereInput[] {
  const filters: Prisma.TicketWhereInput[] = [];

  if (accessToken.allowedQueueIds.length > 0) {
    filters.push({ currentQueueId: { in: accessToken.allowedQueueIds } });
  }

  if (accessToken.allowedAgentIds.length > 0) {
    filters.push({ currentAgentId: { in: accessToken.allowedAgentIds } });
  }

  if (accessToken.allowedInstanceIds.length > 0) {
    filters.push({ whatsappInstanceId: { in: accessToken.allowedInstanceIds } });
  }

  return filters;
}

export function apiTokenCanAccessTicket(
  accessToken: ApiTokenScope,
  ticket: { currentQueueId: string | null; currentAgentId: string | null; whatsappInstanceId: string },
) {
  return (accessToken.allowedQueueIds.length === 0 || Boolean(ticket.currentQueueId && accessToken.allowedQueueIds.includes(ticket.currentQueueId)))
    && (accessToken.allowedAgentIds.length === 0 || Boolean(ticket.currentAgentId && accessToken.allowedAgentIds.includes(ticket.currentAgentId)))
    && (accessToken.allowedInstanceIds.length === 0 || accessToken.allowedInstanceIds.includes(ticket.whatsappInstanceId));
}

export function apiTokenCanAccessTarget(
  accessToken: ApiTokenScope,
  kind: 'queue' | 'agent' | 'instance',
  id: string,
) {
  const allowedIds = kind === 'queue'
    ? accessToken.allowedQueueIds
    : kind === 'agent'
      ? accessToken.allowedAgentIds
      : accessToken.allowedInstanceIds;

  return allowedIds.length === 0 || allowedIds.includes(id);
}

export async function requireApiAccessToken(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  requiredAccess: ApiTokenRequiredAccess = 'read',
  oauthChallenge?: { resourceMetadataUrl: string; scope: string },
) {
  const token = parseBearerToken(request.headers.authorization);

  if (!token) {
    if (oauthChallenge) {
      reply.header('WWW-Authenticate', `Bearer resource_metadata="${oauthChallenge.resourceMetadataUrl}", scope="${oauthChallenge.scope}"`);
    }
    reply.unauthorized('Token Bearer obrigatorio.');
    return null;
  }

  return resolveApiAccessToken(app, request, reply, { tokenHash: hashApiAccessToken(token) }, requiredAccess, oauthChallenge);
}

// Only call after verifying a server-issued, expiring attachment grant.
export async function requireApiAccessTokenForDownloadGrant(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, tokenId: string) {
  return resolveApiAccessToken(app, request, reply, { id: tokenId }, 'read');
}

async function resolveApiAccessToken(
  app: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  where: Prisma.ApiAccessTokenWhereUniqueInput,
  requiredAccess: ApiTokenRequiredAccess,
  oauthChallenge?: { resourceMetadataUrl: string; scope: string },
) {
  const accessToken = await app.prisma.apiAccessToken.findUnique({
    where,
    include: {
      createdByUser: {
        include: {
          agent: {
            select: {
              id: true,
              name: true,
              isBotAgent: true,
              queueLinks: { select: { queueId: true } },
            },
          },
        },
      },
    },
  });

  if (!accessToken || !accessToken.isActive || (accessToken.expiresAt && accessToken.expiresAt.getTime() <= Date.now())) {
    if (oauthChallenge) {
      reply.header('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${oauthChallenge.resourceMetadataUrl}"`);
    }
    reply.unauthorized('Token de API invalido ou inativo.');
    return null;
  }

  if (requiredAccess === 'write' && accessToken.accessMode !== 'read_write') {
    reply.forbidden('Este token esta configurado como somente leitura.');
    return null;
  }

  if (requiredAccess === 'merge' && !accessToken.canMergeTickets) {
    reply.forbidden('Este token nao possui permissao para mesclar tickets.');
    return null;
  }

  let result: typeof accessToken & { oauthUserPermissions?: ReturnType<typeof resolvePermissions> } = accessToken;
  if (accessToken.authType === 'oauth') {
    const owner = accessToken.createdByUser;
    if (!owner || owner.agent?.isBotAgent || describeUserAccessRestriction(owner)) {
      if (oauthChallenge) {
        reply.header('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${oauthChallenge.resourceMetadataUrl}"`);
      }
      reply.unauthorized('A conta que autorizou este acesso está inativa ou bloqueada.');
      return null;
    }

    const oauthUserPermissions = resolvePermissions(owner.role, owner.permissions as Prisma.JsonValue);
    const requiredPermission = externalPermissionRequired(request);
    if (requiredPermission && !oauthUserPermissions[requiredPermission]) {
      if (oauthChallenge) {
        reply.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${oauthScopeForPermission(requiredPermission)}", resource_metadata="${oauthChallenge.resourceMetadataUrl}"`);
      }
      reply.forbidden('O usuário que autorizou esta conexão não possui permissão para executar esta ação.');
      return null;
    }

    let allowedQueueIds = accessToken.allowedQueueIds;
    if (!oauthUserPermissions['tickets.viewAll']) {
      const userQueueIds = owner.agent?.queueLinks.map((link) => link.queueId) ?? [];
      allowedQueueIds = allowedQueueIds.length === 0
        ? userQueueIds
        : allowedQueueIds.filter((id) => userQueueIds.includes(id));
      if (allowedQueueIds.length === 0) allowedQueueIds = [NO_ACCESS_SCOPE_ID];
    }

    let allowedAgentIds = accessToken.allowedAgentIds;
    if (!oauthUserPermissions['tickets.viewAll'] && !oauthUserPermissions['tickets.viewOthers']) {
      const ownAgentId = owner.id;
      allowedAgentIds = allowedAgentIds.length === 0
        ? [ownAgentId]
        : allowedAgentIds.filter((id) => id === ownAgentId);
      if (allowedAgentIds.length === 0) allowedAgentIds = [NO_ACCESS_SCOPE_ID];
    }

    result = {
      ...accessToken,
      allowedQueueIds,
      allowedAgentIds,
      oauthUserPermissions,
    };
  }

  void app.prisma.apiAccessToken.update({
    where: { id: accessToken.id },
    data: { lastUsedAt: new Date() },
  }).catch(() => {});

  return result;
}
