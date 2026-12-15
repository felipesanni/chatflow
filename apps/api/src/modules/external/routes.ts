import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply } from 'fastify';
import { Prisma } from '@prisma/client';
import { apiTokenCanAccessTarget, apiTokenCanAccessTicket, buildApiTokenTicketScopeWhere, requireApiAccessToken, requireApiAccessTokenForDownloadGrant } from '../../lib/api-token-auth.js';
import { deliverOutboundMessage } from '../../lib/outbound-messages.js';
import { loadEnv } from '../../config/env.js';
import { decryptSecret } from '../../lib/secrets.js';
import { MAX_TICKET_ATTACHMENT_BYTES, readTicketAttachment, TicketAttachmentError } from '../../lib/ticket-attachment-reader.js';
import {
  ATTACHMENT_DOWNLOAD_TTL_SECONDS, createAttachmentDownloadGrant, readAttachmentDownloadGrant,
  isOggAttachment, parseAttachmentByteRange, attachmentDownloadPath,
} from '../../lib/ticket-attachment-download.js';
import { resolveApiPublicBaseUrl } from '../../lib/mcp-oauth.js';
import { isGroupTicketHiddenForViewer } from '../../lib/group-ticket-visibility.js';
import { decodeTimestampCursor, encodeTimestampCursor } from '../../lib/timestamp-cursor.js';
import {
  CustomerPhoneIdentityConflictError,
  normalizePhoneNumber,
  resolveCustomerByPhone,
} from '../../lib/customer-phone-identity.js';
import {
  buildActiveTicketIdentityWhere,
  buildTicketAliasCandidates,
  buildTicketChatIdentity,
  normalizeTicketRemoteJid,
  withTicketIdentityLock,
} from '../../lib/ticket-identity.js';

const externalEntityIdentifierSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (/^\d+$/.test(normalized)) {
      return Number(normalized);
    }
    return normalized;
  }

  return value;
}, z.union([z.number().int().positive(), z.string().uuid()]));

const optionalExternalEntityIdentifierSchema = z.preprocess((value) => {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (!normalized) return undefined;
    if (/^\d+$/.test(normalized)) {
      return Number(normalized);
    }
    return normalized;
  }

  return value;
}, z.union([z.number().int().positive(), z.string().uuid()]).optional().nullable());

const externalSendMessageBodySchema = z.object({
  phone: z.string().trim().min(8, 'Informe um telefone valido.'),
  body: z.string().trim().min(1, 'Informe a mensagem.'),
  whatsappInstanceId: externalEntityIdentifierSchema,
  queueId: optionalExternalEntityIdentifierSchema,
  agentId: optionalExternalEntityIdentifierSchema,
  customerName: z.string().trim().min(1).max(160).nullable().optional(),
});

const externalSendTicketMessageParamsSchema = z.object({
  ticketId: z.string().uuid(),
});

const externalListTicketMessagesParamsSchema = z.object({
  ticketId: z.string().uuid(),
});

const externalListTicketMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(200),
  cursor: z.string().trim().min(1).optional(),
});

const externalSendTicketMessageBodySchema = z.object({
  body: z.string().trim().min(1, 'Informe a mensagem.'),
  replyToMessageId: z.string().uuid().optional().nullable(),
  internalNote: z.boolean().optional().default(false),
});

const externalListQuerySchema = z.object({
  search: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
});

const externalTicketListQuerySchema = externalListQuerySchema.extend({
  status: z.enum(['open', 'pending', 'closed']).optional(),
  phone: z.string().trim().min(8).optional(),
  queueId: optionalExternalEntityIdentifierSchema,
  agentId: optionalExternalEntityIdentifierSchema,
  whatsappInstanceId: optionalExternalEntityIdentifierSchema,
  cursor: z.string().trim().min(1).optional(),
});

const externalCustomerListQuerySchema = externalListQuerySchema.extend({
  phone: z.string().trim().min(8).optional(),
});

const externalMessageFeedQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(100),
  after: z.string().trim().min(1).optional(),
  direction: z.enum(['inbound', 'outbound', 'system']).optional(),
  ticketId: z.string().uuid().optional(),
});

const externalTransferTicketParamsSchema = z.object({
  ticketId: z.string().uuid(),
});

const externalTransferTicketBodySchema = z.object({
  agentId: optionalExternalEntityIdentifierSchema,
  queueId: optionalExternalEntityIdentifierSchema,
  note: z.string().trim().optional().default(''),
}).refine((value) => value.agentId || value.queueId, {
  message: 'Informe um agente, uma fila ou ambos para transferir o ticket.',
});

type ExternalTicketSnapshot = {
  id: string;
  status: 'open' | 'pending' | 'closed';
  customerNameSnapshot: string;
  customerAvatarUrl: string | null;
  externalChatId: string;
  externalContactId: string | null;
  isGroup: boolean;
  title: string | null;
  currentAgent: { id: string; name: string } | null;
  currentQueue: { id: string; name: string; color: string | null } | null;
  whatsappInstance: { id: string; name: string };
  updatedAt: Date;
};

type ExternalTicketResult = {
  created: boolean;
  ticket: ExternalTicketSnapshot;
};

async function findOrCreateCustomer(
  tx: Prisma.TransactionClient,
  params: { name?: string | null; phoneE164: string },
) {
  const resolution = await resolveCustomerByPhone(tx, params.phoneE164, {
    createData: {
      id: randomUUID(),
      name: params.name ?? normalizePhoneNumber(params.phoneE164) ?? params.phoneE164,
      isNameManuallySet: Boolean(params.name),
    },
    updateExisting: async (transaction, existing) => {
      const nextName = existing.crmContactId || existing.isNameManuallySet
        ? existing.name
        : params.name ?? existing.name;
      if (nextName === existing.name) return existing;
      return transaction.customer.update({
        where: { id: existing.id },
        data: { name: nextName, isNameManuallySet: Boolean(params.name) },
      });
    },
  });

  if (resolution.conflict || !resolution.customer) throw new CustomerPhoneIdentityConflictError();
  return resolution.customer;
}

function serializeExternalTicket(ticket: {
  id: string;
  status: 'open' | 'pending' | 'closed';
  customerNameSnapshot: string;
  customerAvatarUrl: string | null;
  externalChatId: string;
  externalContactId: string | null;
  isGroup: boolean;
  title: string | null;
  currentAgent: { id: string; name: string } | null;
  currentQueue: { id: string; name: string; color: string | null } | null;
  whatsappInstance: { id: string; name: string };
  updatedAt: Date;
}) {
  const manualGroupName = ticket.isGroup && ticket.title?.trim() ? ticket.title.trim() : null;

  return {
    id: ticket.id,
    status: ticket.status,
    customerName: manualGroupName ?? ticket.customerNameSnapshot,
    customerAvatarUrl: ticket.customerAvatarUrl,
    externalChatId: ticket.externalChatId,
    externalContactId: ticket.externalContactId,
    currentAgent: ticket.currentAgent,
    currentQueue: ticket.currentQueue,
    whatsappInstance: ticket.whatsappInstance,
    updatedAt: ticket.updatedAt,
  };
}

function serializeExternalCustomer(customer: {
  id: string;
  name: string;
  phoneE164: string | null;
  avatarUrl: string | null;
  email: string | null;
  companyName: string | null;
  notes: string | null;
  updatedAt: Date;
}) {
  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phoneE164,
    avatarUrl: customer.avatarUrl,
    email: customer.email,
    companyName: customer.companyName,
    notes: customer.notes,
    updatedAt: customer.updatedAt,
  };
}

function serializeExternalAgent(agent: {
  id: string;
  publicId: number;
  name: string;
  avatarUrl: string | null;
  presence: string;
  isBotAgent: boolean;
  user: { id: string; email: string; role: string } | null;
}) {
  return {
    id: agent.id,
    publicId: agent.publicId,
    name: agent.name,
    avatarUrl: agent.avatarUrl,
    presence: agent.presence,
    isBotAgent: agent.isBotAgent,
    user: agent.user
      ? {
          id: agent.user.id,
          email: agent.user.email,
          role: agent.user.role,
        }
      : null,
  };
}

function serializeExternalQueue(queue: {
  id: string;
  publicId: number;
  name: string;
  color: string | null;
  isActive: boolean;
  isBotQueue: boolean;
}) {
  return {
    id: queue.id,
    publicId: queue.publicId,
    name: queue.name,
    color: queue.color,
    isActive: queue.isActive,
    isBotQueue: queue.isBotQueue,
  };
}

function normalizeSizeBytes(value: unknown) {
  if (typeof value === 'bigint') {
    const normalized = Number(value);
    return Number.isSafeInteger(normalized) ? normalized : null;
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  return null;
}

function normalizeStoredReactions(value: unknown) {
  if (!Array.isArray(value)) {
    return [] as Array<{
      emoji: string;
      actorType: 'agent' | 'contact';
      actorId: string | null;
      actorName: string | null;
      createdAt: string;
    }>;
  }

  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') {
      return [];
    }

    const record = item as Record<string, unknown>;
    const emoji = typeof record.emoji === 'string' ? record.emoji.trim() : '';
    if (!emoji) {
      return [];
    }

    return [{
      emoji,
      actorType: record.actorType === 'agent' ? 'agent' : 'contact',
      actorId: typeof record.actorId === 'string' ? record.actorId : null,
      actorName: typeof record.actorName === 'string' ? record.actorName : null,
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    }];
  });
}

function serializeMessageReactions(rawPayload: unknown) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return [];
  }

  return normalizeStoredReactions((rawPayload as Record<string, unknown>).chatflowReactions);
}

function serializeDeletedState(rawPayload: unknown) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return null;
  }

  const deleted = (rawPayload as Record<string, unknown>).chatflowDeleted;
  if (!deleted || typeof deleted !== 'object' || Array.isArray(deleted)) {
    return null;
  }

  const record = deleted as Record<string, unknown>;
  if (record.isDeleted !== true) {
    return null;
  }

  return {
    isDeleted: true,
    deletedAt: typeof record.deletedAt === 'string' ? record.deletedAt : null,
    scope: typeof record.scope === 'string' ? record.scope : null,
  };
}

function serializeInternalNoteState(rawPayload: unknown) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return false;
  }

  return (rawPayload as Record<string, unknown>).chatflowInternalNote === true;
}

function serializeExternalMessage(message: any) {
  return {
    id: message.id,
    ticketId: message.ticketId,
    direction: message.direction,
    contentType: message.contentType,
    body: message.body,
    senderName: message.senderNameSnapshot,
    externalMessageId: message.externalMessageId,
    editedAt: message.editedAt,
    internalNote: serializeInternalNoteState(message.rawPayload),
    createdAt: message.createdAt,
    reactions: serializeMessageReactions(message.rawPayload),
    deleted: serializeDeletedState(message.rawPayload),
    replyToMessage: message.replyToMessage
      ? {
          id: message.replyToMessage.id,
          direction: message.replyToMessage.direction,
          contentType: message.replyToMessage.contentType,
          body: message.replyToMessage.body,
          senderName: message.replyToMessage.senderNameSnapshot,
          createdAt: message.replyToMessage.createdAt,
          internalNote: serializeInternalNoteState(message.replyToMessage.rawPayload),
          deleted: serializeDeletedState(message.replyToMessage.rawPayload),
          attachments: message.replyToMessage.attachments.map((attachment: any) => ({
            id: attachment.id,
            fileName: attachment.fileName,
            mimeType: attachment.mimeType,
            sizeBytes: normalizeSizeBytes(attachment.sizeBytes),
            createdAt: attachment.createdAt,
          })),
        }
      : null,
    senderAgent: message.senderAgent ? { id: message.senderAgent.id, name: message.senderAgent.name } : null,
    attachments: message.attachments.map((attachment: any) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: normalizeSizeBytes(attachment.sizeBytes),
      createdAt: attachment.createdAt,
    })),
  };
}

type ReadAccessToken = NonNullable<Awaited<ReturnType<typeof requireApiAccessToken>>>;
const attachmentParamsSchema = z.object({ ticketId: z.string().uuid(), attachmentId: z.string().uuid() });

async function findReadableTicketAttachment(
  app: FastifyInstance, reply: FastifyReply, accessToken: ReadAccessToken,
  params: z.infer<typeof attachmentParamsSchema>,
) {
    const attachment = await app.prisma.attachment.findFirst({
      where: { id: params.attachmentId, message: { ticketId: params.ticketId } },
      include: {
        message: {
          select: {
            externalMessageId: true, direction: true, rawPayload: true,
            ticket: {
              select: {
                currentAgentId: true, currentQueueId: true, whatsappInstanceId: true,
                status: true, externalChatId: true, isGroup: true,
                hiddenForUsers: { select: { userId: true } },
                whatsappInstance: { select: { baseUrl: true, evolutionInstanceName: true, apiKeyEncrypted: true } },
              },
            },
          },
        },
      },
    });
    if (!attachment) {
      reply.code(404).send({ code: 'attachment_not_found', message: 'Anexo não encontrado neste ticket.' });
      return null;
    }
    const ticket = attachment.message.ticket;
    const owner = accessToken.createdByUser;
    const groupDenied = ticket.isGroup && accessToken.oauthUserPermissions && (
      !accessToken.oauthUserPermissions['tickets.groups'] || !owner ||
      isGroupTicketHiddenForViewer(ticket, { id: owner.id, role: owner.role })
    );
    if (!apiTokenCanAccessTicket(accessToken, ticket) || groupDenied ||
      (ticket.status === 'closed' && accessToken.oauthUserPermissions && !accessToken.oauthUserPermissions['tickets.closedView'])) {
      reply.code(403).send({ code: 'attachment_forbidden', message: 'Este token não possui acesso ao ticket ou à instância.' });
      return null;
    }
    return attachment;
}

export const externalRoutes: FastifyPluginAsync = async (app) => {
  app.get('/external/tickets/:ticketId/attachments/:attachmentId', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'read');
    if (!accessToken) return;
    const params = attachmentParamsSchema.parse(request.params);
    const attachment = await findReadableTicketAttachment(app, reply, accessToken, params);
    if (!attachment) return;
    const ticket = attachment.message.ticket;
    try {
      const instance = ticket.whatsappInstance;
      const result = await readTicketAttachment(attachment, {
        externalMessageId: attachment.message.externalMessageId,
        direction: attachment.message.direction,
        rawPayload: attachment.message.rawPayload,
        ticket: {
          externalChatId: ticket.externalChatId,
          whatsappInstance: {
            baseUrl: instance.baseUrl,
            evolutionInstanceName: instance.evolutionInstanceName,
            apiKey: decryptSecret(instance.apiKeyEncrypted, loadEnv().SESSION_SECRET),
          },
        },
      });
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Chatflow-Attachment-Name', Buffer.from(result.fileName, 'utf8').toString('base64url'))
        .type(result.mimeType)
        .send(result.bytes);
    } catch (error) {
      if (error instanceof TicketAttachmentError) {
        return reply.code(error.status).send({ code: error.code, message: error.message });
      }
      request.log.error({ code: 'attachment_read_failed' }, 'Falha ao recuperar anexo do ticket.');
      return reply.code(503).send({ code: 'attachment_provider_unavailable', message: 'A integração de mídia está indisponível. Tente novamente.' });
    }
  });

  app.get('/external/tickets/:ticketId/attachments/:attachmentId/download-url', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'read');
    if (!accessToken) return;
    const params = attachmentParamsSchema.parse(request.params);
    const attachment = await findReadableTicketAttachment(app, reply, accessToken, params);
    if (!attachment) return;
    if (!isOggAttachment(attachment.mimeType)) {
      return reply.code(415).send({ code: 'attachment_type_unsupported', message: 'O link temporário está disponível para áudio OGG/Opus.' });
    }
    if (attachment.sizeBytes !== null && attachment.sizeBytes > MAX_TICKET_ATTACHMENT_BYTES) {
      return reply.code(413).send({ code: 'attachment_too_large', message: 'O anexo excede o limite de 12 MiB.' });
    }
    const env = loadEnv();
    const base = resolveApiPublicBaseUrl(env);
    if (env.NODE_ENV === 'production' && new URL(base).protocol !== 'https:') {
      return reply.code(503).send({ code: 'download_url_unavailable', message: 'Configure API_PUBLIC_URL com HTTPS para emitir links de áudio.' });
    }
    const grant = createAttachmentDownloadGrant({ ...params, tokenId: accessToken.id }, env.SESSION_SECRET);
    return reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').send({
      ...params, fileName: attachment.fileName ?? 'audio.ogg', mimeType: 'audio/ogg',
      url: `${base}${attachmentDownloadPath(grant.value)}`,
      expiresAt: new Date(grant.expiresAt).toISOString(), expiresInSeconds: ATTACHMENT_DOWNLOAD_TTL_SECONDS,
    });
  });

  app.get('/external/attachment-downloads/:partOne/:partTwo', { logLevel: 'silent' }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff');
    const { partOne, partTwo } = z.object({ partOne: z.string(), partTwo: z.string() }).parse(request.params);
    const value = partOne + partTwo;
    const env = loadEnv();
    const grant = readAttachmentDownloadGrant(value, env.SESSION_SECRET);
    if (!grant) return reply.code(403).send({ code: 'download_invalid', message: 'Link de download inválido.' });
    if (grant.expired) return reply.code(410).send({ code: 'download_expired', message: 'Link expirado. Solicite um novo link pelo MCP.' });
    const accessToken = await requireApiAccessTokenForDownloadGrant(app, request, reply, grant.tokenId);
    if (!accessToken) return;
    const attachment = await findReadableTicketAttachment(app, reply, accessToken, grant);
    if (!attachment) return;
    if (!isOggAttachment(attachment.mimeType)) {
      return reply.code(415).send({ code: 'attachment_type_unsupported', message: 'O anexo não é um áudio OGG/Opus.' });
    }
    try {
      const ticket = attachment.message.ticket;
      const instance = ticket.whatsappInstance;
      const result = await readTicketAttachment(attachment, {
        externalMessageId: attachment.message.externalMessageId, direction: attachment.message.direction,
        rawPayload: attachment.message.rawPayload,
        ticket: { externalChatId: ticket.externalChatId, whatsappInstance: {
          baseUrl: instance.baseUrl, evolutionInstanceName: instance.evolutionInstanceName,
          apiKey: decryptSecret(instance.apiKeyEncrypted, env.SESSION_SECRET),
        } },
      });
      if (result.mimeType !== 'audio/ogg') {
        return reply.code(415).send({ code: 'attachment_type_unsupported', message: 'O anexo não é um áudio OGG/Opus.' });
      }
      const range = parseAttachmentByteRange(request.headers.range, result.sizeBytes);
      if (range === false) {
        return reply.header('Content-Range', `bytes */${result.sizeBytes}`).code(416).send();
      }
      const encodedName = encodeURIComponent(result.fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      reply.header('Content-Disposition', `inline; filename="audio.ogg"; filename*=UTF-8''${encodedName}`)
        .header('Accept-Ranges', 'bytes').type('audio/ogg; codecs=opus');
      if (range) {
        reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${result.sizeBytes}`);
        return reply.send(result.bytes.subarray(range.start, range.end + 1));
      }
      return reply.send(result.bytes);
    } catch (error) {
      if (error instanceof TicketAttachmentError) return reply.code(error.status).send({ code: error.code, message: error.message });
      return reply.code(503).send({ code: 'attachment_provider_unavailable', message: 'A integração de mídia está indisponível. Tente novamente.' });
    }
  });

  app.get('/external/tickets', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalTicketListQuerySchema.parse(request.query ?? {});
    const cursor = query.cursor ? decodeTimestampCursor(query.cursor) : null;

    if (query.cursor && !cursor) {
      return reply.badRequest('Cursor de tickets invalido.');
    }

    const normalizedPhone = query.phone ? normalizePhoneNumber(query.phone) ?? undefined : undefined;
    const ticketAndFilters: Prisma.TicketWhereInput[] = [];

    if (cursor) {
      ticketAndFilters.push({
        OR: [
          { updatedAt: { lt: cursor.timestamp } },
          { updatedAt: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }

    if (normalizedPhone) {
      ticketAndFilters.push({
        OR: [
          { externalContactId: normalizedPhone },
          { externalChatId: normalizeTicketRemoteJid(normalizedPhone) },
        ],
      });
    }

    if (query.search) {
      ticketAndFilters.push({
        OR: [
          { customerNameSnapshot: { contains: query.search, mode: 'insensitive' } },
          { title: { contains: query.search, mode: 'insensitive' } },
          { externalChatId: { contains: query.search, mode: 'insensitive' } },
          { externalContactId: { contains: query.search, mode: 'insensitive' } },
          { lastMessagePreview: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }

    const items = await app.prisma.ticket.findMany({
      where: {
        status: query.status,
        ...(query.queueId
          ? {
              currentQueue: typeof query.queueId === 'number'
                ? { publicId: query.queueId }
                : { id: query.queueId },
            }
          : {}),
        ...(query.agentId
          ? {
              currentAgent: typeof query.agentId === 'number'
                ? { publicId: query.agentId }
                : { id: query.agentId },
            }
          : {}),
        ...(query.whatsappInstanceId
          ? {
              whatsappInstance: typeof query.whatsappInstanceId === 'number'
                ? { publicId: query.whatsappInstanceId }
                : { id: query.whatsappInstanceId },
            }
          : {}),
        ...((ticketAndFilters.length + buildApiTokenTicketScopeWhere(accessToken).length) > 0
          ? { AND: [...ticketAndFilters, ...buildApiTokenTicketScopeWhere(accessToken)] }
          : {}),
      },
      include: {
        currentAgent: { select: { id: true, name: true } },
        currentQueue: { select: { id: true, name: true, color: true } },
        whatsappInstance: { select: { id: true, name: true } },
      },
      orderBy: [
        { updatedAt: 'desc' },
        { id: 'desc' },
      ],
      take: query.limit + 1,
    });

    const hasMore = items.length > query.limit;
    const pageItems = items.slice(0, query.limit);
    const oldestItem = pageItems[pageItems.length - 1];
    const nextCursor = hasMore && oldestItem
      ? encodeTimestampCursor({
          id: oldestItem.id,
          timestamp: oldestItem.updatedAt,
        })
      : null;

    return {
      items: pageItems.map((item) => serializeExternalTicket(item)),
      pagination: {
        limit: query.limit,
        hasMore,
        nextCursor,
      },
    };
  });

  app.get('/external/customers', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalCustomerListQuerySchema.parse(request.query ?? {});
    const normalizedPhone = query.phone ? normalizePhoneNumber(query.phone) ?? undefined : undefined;
    const customerAndFilters: Prisma.CustomerWhereInput[] = [];

    if (normalizedPhone) {
      customerAndFilters.push({
        phoneE164: normalizedPhone,
      });
    }

    if (query.search) {
      customerAndFilters.push({
        OR: [
          { name: { contains: query.search, mode: 'insensitive' } },
          { phoneE164: { contains: query.search, mode: 'insensitive' } },
          { email: { contains: query.search, mode: 'insensitive' } },
          { companyName: { contains: query.search, mode: 'insensitive' } },
        ],
      });
    }

    const tokenTicketScope = buildApiTokenTicketScopeWhere(accessToken);
    if (tokenTicketScope.length > 0) {
      customerAndFilters.push({
        tickets: { some: { AND: tokenTicketScope } },
      });
    }

    const items = await app.prisma.customer.findMany({
      where: customerAndFilters.length > 0 ? { AND: customerAndFilters } : undefined,
      orderBy: [
        { updatedAt: 'desc' },
        { createdAt: 'desc' },
      ],
      take: query.limit,
    });

    return {
      items: items.map((item) => serializeExternalCustomer(item)),
    };
  });

  app.get('/external/users', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalListQuerySchema.parse(request.query ?? {});

    const items = await app.prisma.agent.findMany({
      where: {
        ...(accessToken.allowedAgentIds.length > 0 ? { id: { in: accessToken.allowedAgentIds } } : {}),
        ...(query.search
          ? {
              OR: [
                { name: { contains: query.search, mode: 'insensitive' as const } },
                { user: { email: { contains: query.search, mode: 'insensitive' as const } } },
              ],
            }
          : {}),
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            role: true,
          },
        },
      },
      orderBy: [
        { isBotAgent: 'asc' },
        { name: 'asc' },
      ],
      take: query.limit,
    });

    return {
      items: items.map((item) => serializeExternalAgent(item)),
    };
  });

  app.get('/external/queues', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalListQuerySchema.parse(request.query ?? {});

    const items = await app.prisma.queue.findMany({
      where: {
        ...(accessToken.allowedQueueIds.length > 0 ? { id: { in: accessToken.allowedQueueIds } } : {}),
        ...(query.search ? { name: { contains: query.search, mode: 'insensitive' as const } } : {}),
      },
      orderBy: [
        { isBotQueue: 'asc' },
        { name: 'asc' },
      ],
      take: query.limit,
    });

    return {
      items: items.map((item) => serializeExternalQueue(item)),
    };
  });

  app.get('/external/instances', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalListQuerySchema.parse(request.query ?? {});
    const items = await app.prisma.whatsAppInstance.findMany({
      where: {
        ...(accessToken.allowedInstanceIds.length > 0 ? { id: { in: accessToken.allowedInstanceIds } } : {}),
        ...(query.search ? { name: { contains: query.search, mode: 'insensitive' as const } } : {}),
      },
      select: { id: true, publicId: true, name: true, status: true },
      orderBy: { name: 'asc' },
      take: query.limit,
    });

    return { items };
  });

  app.get('/external/messages', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const query = externalMessageFeedQuerySchema.parse(request.query ?? {});
    const cursor = query.after ? decodeTimestampCursor(query.after) : null;
    if (query.after && !cursor) return reply.badRequest('Cursor de mensagens invalido.');

    const ticketScope = buildApiTokenTicketScopeWhere(accessToken);
    const ticketFilters: Prisma.TicketWhereInput[] = [...ticketScope];
    if (query.ticketId) ticketFilters.push({ id: query.ticketId });

    const messageFilters: Prisma.TicketMessageWhereInput[] = [];
    if (ticketFilters.length > 0) messageFilters.push({ ticket: { is: { AND: ticketFilters } } });
    if (query.direction) messageFilters.push({ direction: query.direction });
    if (cursor) {
      messageFilters.push({
        OR: [
          { createdAt: { gt: cursor.timestamp } },
          { createdAt: cursor.timestamp, id: { gt: cursor.id } },
        ],
      });
    }

    const items = await app.prisma.ticketMessage.findMany({
      where: messageFilters.length > 0 ? { AND: messageFilters } : undefined,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      include: {
        senderAgent: true,
        attachments: true,
        replyToMessage: { include: { attachments: true } },
        ticket: {
          select: {
            id: true,
            status: true,
            customerNameSnapshot: true,
            externalContactId: true,
            currentAgent: { select: { id: true, name: true } },
            currentQueue: { select: { id: true, name: true } },
            whatsappInstance: { select: { id: true, name: true } },
          },
        },
      },
    });

    const hasMore = items.length > query.limit;
    const pageItems = items.slice(0, query.limit);
    const latestItem = pageItems[pageItems.length - 1];
    const nextCursor = latestItem
      ? encodeTimestampCursor({ id: latestItem.id, timestamp: latestItem.createdAt })
      : query.after ?? null;

    return {
      items: pageItems.map((item) => ({
        ...serializeExternalMessage(item),
        ticket: {
          id: item.ticket.id,
          status: item.ticket.status,
          customerName: item.ticket.customerNameSnapshot,
          phone: item.ticket.externalContactId,
          currentAgent: item.ticket.currentAgent,
          currentQueue: item.ticket.currentQueue,
          whatsappInstance: item.ticket.whatsappInstance,
        },
      })),
      pagination: { limit: query.limit, hasMore, nextCursor },
    };
  });

  app.post('/external/messages/send', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'write');
    if (!accessToken) return;

    const body = externalSendMessageBodySchema.parse(request.body);
    const normalizedPhone = normalizePhoneNumber(body.phone);
    if (!normalizedPhone) return reply.badRequest('Informe um telefone valido.');
    const remoteJid = normalizeTicketRemoteJid(normalizedPhone);
    const identity = buildTicketChatIdentity({
      remoteJid,
      phone: normalizedPhone,
      isGroup: false,
    });

    const instance = await app.prisma.whatsAppInstance.findUnique({
      where: typeof body.whatsappInstanceId === 'number'
        ? { publicId: body.whatsappInstanceId }
        : { id: body.whatsappInstanceId },
      select: {
        id: true,
        publicId: true,
        name: true,
      },
    });

    if (!instance) {
      return reply.notFound('Instancia nao encontrada.');
    }

    if (!apiTokenCanAccessTarget(accessToken, 'instance', instance.id)) {
      return reply.forbidden('Este token nao possui acesso a instancia selecionada.');
    }

    const queue = body.queueId
      ? await app.prisma.queue.findUnique({
          where: typeof body.queueId === 'number'
            ? { publicId: body.queueId }
            : { id: body.queueId },
          select: { id: true, publicId: true, name: true, color: true },
        })
      : null;

    if (body.queueId && !queue) {
      return reply.notFound('Fila nao encontrada.');
    }

    if (queue && !apiTokenCanAccessTarget(accessToken, 'queue', queue.id)) {
      return reply.forbidden('Este token nao possui acesso a fila selecionada.');
    }
    if (accessToken.allowedQueueIds.length > 0 && !queue) {
      return reply.forbidden('Este token precisa selecionar uma das filas permitidas para iniciar a conversa.');
    }

    const agent = body.agentId
      ? await app.prisma.agent.findUnique({
          where: typeof body.agentId === 'number'
            ? { publicId: body.agentId }
            : { id: body.agentId },
          include: {
            user: {
              select: {
                id: true,
                email: true,
              },
            },
          },
        })
      : null;

    if (body.agentId && !agent) {
      return reply.notFound('Agente nao encontrado.');
    }

    if (agent && !apiTokenCanAccessTarget(accessToken, 'agent', agent.id)) {
      return reply.forbidden('Este token nao possui acesso ao agente selecionado.');
    }
    if (accessToken.allowedAgentIds.length > 0 && !agent) {
      return reply.forbidden('Este token precisa selecionar um dos agentes permitidos para iniciar a conversa.');
    }

    const fallbackActorUserId = accessToken.createdByUser?.id ?? agent?.user.id ?? null;
    const actorUserId = agent?.user.id ?? fallbackActorUserId;

    if (!actorUserId) {
      return reply.forbidden('O token nao possui um usuario responsavel para assinar a mensagem.');
    }

    const ticketResult = await withTicketIdentityLock(app.prisma, {
      whatsappInstanceId: instance.id,
      canonicalChatId: identity.canonicalChatId,
    }, async (tx): Promise<ExternalTicketResult> => {
      const existing = await tx.ticket.findFirst({
        where: buildActiveTicketIdentityWhere(instance.id, identity),
        include: {
          currentAgent: {
            select: {
              id: true,
              name: true,
            },
          },
          currentQueue: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
          whatsappInstance: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      if (existing) {
        return {
          created: false,
          ticket: existing,
        };
      }

      const customer = await findOrCreateCustomer(tx, {
        name: body.customerName ?? null,
        phoneE164: normalizedPhone,
      });

      const ticket = await tx.ticket.create({
        data: {
          id: randomUUID(),
          customerId: customer.id,
          customerNameSnapshot: customer.name,
          customerAvatarUrl: customer.avatarUrl,
          externalChatId: identity.canonicalChatId ?? remoteJid,
          externalContactId: normalizedPhone,
          isGroup: false,
          status: 'open',
          whatsappInstanceId: instance.id,
          currentQueueId: queue?.id ?? null,
          currentAgentId: agent?.id ?? null,
        },
        include: {
          currentAgent: {
            select: {
              id: true,
              name: true,
            },
          },
          currentQueue: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
          whatsappInstance: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      });

      const aliasCandidates = buildTicketAliasCandidates({
        remoteJid,
        canonicalChatId: identity.canonicalChatId,
        contactId: normalizedPhone,
        aliases: identity.lookupChatIds,
      });

      if (aliasCandidates.length > 0) {
        await Promise.all(aliasCandidates.map((alias) => tx.ticketChatAlias.upsert({
          where: {
            whatsappInstanceId_alias: {
              whatsappInstanceId: instance.id,
              alias,
            },
          },
          create: {
            id: randomUUID(),
            whatsappInstanceId: instance.id,
            ticketId: ticket.id,
            alias,
          },
          update: {
            ticketId: ticket.id,
            lastSeenAt: new Date(),
          },
        })));
      }

      await tx.ticketEvent.create({
        data: {
          id: randomUUID(),
          ticketId: ticket.id,
          eventType: 'created',
          actorUserId,
          metadata: {
            source: 'external_api',
            tokenId: accessToken.id,
            tokenName: accessToken.name,
          },
        },
      });

      return {
        created: true,
        ticket,
      };
    }).catch((error: unknown) => {
      if (error instanceof CustomerPhoneIdentityConflictError) return null;
      throw error;
    });

    if (!ticketResult) {
      return reply.conflict('Este telefone corresponde a mais de um contato ligado ao CRM. Resolva o vínculo antes de iniciar o atendimento.');
    }

    if (!apiTokenCanAccessTicket(accessToken, {
      currentAgentId: ticketResult.ticket.currentAgent?.id ?? null,
      currentQueueId: ticketResult.ticket.currentQueue?.id ?? null,
      whatsappInstanceId: instance.id,
    })) {
      if (ticketResult.created) {
        await app.prisma.ticket.delete({ where: { id: ticketResult.ticket.id } }).catch(() => {});
      }
      return reply.forbidden('Este token nao possui acesso a conversa vinculada a este contato.');
    }

    try {
      const delivered = await deliverOutboundMessage(app, {
        ticketId: ticketResult.ticket.id,
        actorUserId,
        body: body.body,
        preserveCurrentAgent: true,
        preserveCurrentStatus: true,
        suppressSignature: true,
      });

      return reply.code(201).send({
        created: ticketResult.created,
        item: serializeExternalTicket(ticketResult.ticket),
        message: {
          id: delivered.message.id,
          body: delivered.message.body,
          createdAt: delivered.message.createdAt,
        },
      });
    } catch (error) {
      if (ticketResult.created) {
        await app.prisma.ticket.delete({
          where: { id: ticketResult.ticket.id },
        }).catch(() => {});
      }

      app.log.error({
        action: 'external_message_send_failed',
        tokenId: accessToken.id,
        ticketId: ticketResult.ticket.id,
        error,
      }, 'Falha ao enviar mensagem via API externa.');

      return reply.code(502).send({
        code: 'external_delivery_failed',
        message: 'Nao foi possivel enviar a mensagem pela instância selecionada.',
      });
    }
  });

  app.post('/external/tickets/:ticketId/messages', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'write');
    if (!accessToken) return;

    const params = externalSendTicketMessageParamsSchema.parse(request.params);
    const body = externalSendTicketMessageBodySchema.parse(request.body ?? {});

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        currentAgentId: true,
        currentQueueId: true,
        whatsappInstanceId: true,
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!apiTokenCanAccessTicket(accessToken, ticket)) {
      return reply.forbidden('Este token nao possui acesso a este ticket.');
    }

    const actorUserId = accessToken.createdByUser?.id ?? ticket.currentAgentId ?? null;

    if (!actorUserId) {
      return reply.forbidden('O token nao possui um usuario responsavel para enviar mensagem neste ticket.');
    }

    try {
      const delivered = await deliverOutboundMessage(app, {
        ticketId: ticket.id,
        actorUserId,
        body: body.body,
        replyToMessageId: body.replyToMessageId ?? null,
        internalNote: body.internalNote,
        preserveCurrentAgent: true,
        preserveCurrentStatus: true,
        suppressSignature: true,
      });

      return reply.code(201).send({
        item: {
          id: delivered.message.id,
          ticketId: delivered.message.ticketId,
          body: delivered.message.body,
          createdAt: delivered.message.createdAt,
          externalMessageId: delivered.message.externalMessageId,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'Mensagem citada nao encontrada neste ticket.') {
        return reply.badRequest(error.message);
      }

      app.log.error({
        action: 'external_ticket_message_send_failed',
        tokenId: accessToken.id,
        ticketId: ticket.id,
        error,
      }, 'Falha ao enviar mensagem via API externa para ticket especifico.');

      return reply.code(502).send({
        code: 'external_delivery_failed',
        message: 'Nao foi possivel enviar a mensagem para o ticket informado.',
      });
    }
  });

  app.get('/external/tickets/:ticketId/messages', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply);
    if (!accessToken) return;

    const params = externalListTicketMessagesParamsSchema.parse(request.params);
    const query = externalListTicketMessagesQuerySchema.parse(request.query ?? {});
    const cursor = query.cursor ? decodeTimestampCursor(query.cursor) : null;

    if (query.cursor && !cursor) {
      return reply.badRequest('Cursor de mensagens invalido.');
    }

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        currentAgentId: true,
        currentQueueId: true,
        whatsappInstanceId: true,
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!apiTokenCanAccessTicket(accessToken, ticket)) {
      return reply.forbidden('Este token nao possui acesso a este ticket.');
    }

    const items = await app.prisma.ticketMessage.findMany({
      where: {
        ticketId: params.ticketId,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.timestamp } },
                { createdAt: cursor.timestamp, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [
        { createdAt: 'desc' },
        { id: 'desc' },
      ],
      take: query.limit + 1,
      include: {
        senderAgent: true,
        attachments: true,
        replyToMessage: {
          include: {
            attachments: true,
          },
        },
      },
    });

    const hasMore = items.length > query.limit;
    const pageItems = items.slice(0, query.limit);
    const oldestItem = pageItems[pageItems.length - 1];
    const nextCursor = hasMore && oldestItem
      ? encodeTimestampCursor({
          id: oldestItem.id,
          timestamp: oldestItem.createdAt,
        })
      : null;

    return reply.code(200).send({
      items: pageItems.map((item) => serializeExternalMessage(item)).reverse(),
      pagination: {
        limit: query.limit,
        hasMore,
        nextCursor,
      },
    });
  });

  app.post('/external/tickets/:ticketId/transfer', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'write');
    if (!accessToken) return;

    const params = externalTransferTicketParamsSchema.parse(request.params);
    const body = externalTransferTicketBodySchema.parse(request.body ?? {});

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: { select: { id: true, name: true } },
        currentQueue: { select: { id: true, name: true, color: true } },
        whatsappInstance: { select: { id: true, name: true } },
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!apiTokenCanAccessTicket(accessToken, ticket)) {
      return reply.forbidden('Este token nao possui acesso a este ticket.');
    }

    const targetAgent = body.agentId
      ? await app.prisma.agent.findUnique({
          where: typeof body.agentId === 'number'
            ? { publicId: body.agentId }
            : { id: body.agentId },
          include: {
            user: {
              select: {
                id: true,
                email: true,
              },
            },
          },
        })
      : null;

    if (body.agentId && !targetAgent) {
      return reply.notFound('Agente nao encontrado.');
    }

    if (targetAgent && !apiTokenCanAccessTarget(accessToken, 'agent', targetAgent.id)) {
      return reply.forbidden('Este token nao possui acesso ao agente de destino.');
    }
    if (accessToken.allowedAgentIds.length > 0 && !targetAgent) {
      return reply.forbidden('Este token precisa manter o ticket com um dos agentes permitidos.');
    }

    const targetQueue = body.queueId
      ? await app.prisma.queue.findUnique({
          where: typeof body.queueId === 'number'
            ? { publicId: body.queueId }
            : { id: body.queueId },
          select: { id: true, publicId: true, name: true, color: true },
        })
      : null;

    if (body.queueId && !targetQueue) {
      return reply.notFound('Fila nao encontrada.');
    }

    if (targetQueue && !apiTokenCanAccessTarget(accessToken, 'queue', targetQueue.id)) {
      return reply.forbidden('Este token nao possui acesso a fila de destino.');
    }

    const actorUserId = accessToken.createdByUser?.id ?? targetAgent?.user?.id ?? null;
    if (!actorUserId) {
      return reply.forbidden('O token nao possui um usuario responsavel para registrar a transferencia.');
    }

    const reason = targetAgent
      ? 'Transferencia via API externa'
      : 'Transferencia via API externa para fila sem agente definido';

    const updated = await app.prisma.ticket.update({
      where: { id: ticket.id },
      data: {
        currentAgentId: targetAgent?.id ?? null,
        currentQueueId: targetQueue?.id ?? ticket.currentQueueId ?? null,
        status: targetAgent ? 'open' : 'pending',
      },
      include: {
        currentAgent: { select: { id: true, name: true } },
        currentQueue: { select: { id: true, name: true, color: true } },
        whatsappInstance: { select: { id: true, name: true } },
      },
    });

    await app.prisma.ticketAssignment.create({
      data: {
        id: randomUUID(),
        ticketId: updated.id,
        fromAgentId: ticket.currentAgentId,
        toAgentId: targetAgent?.id ?? null,
        fromQueueId: ticket.currentQueueId,
        toQueueId: targetQueue?.id ?? ticket.currentQueueId ?? null,
        reason,
        createdByUserId: actorUserId,
      },
    });

    const transferEvent = await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: updated.id,
        eventType: 'transferred',
        actorUserId,
        metadata: {
          source: 'external_api',
          tokenId: accessToken.id,
          tokenName: accessToken.name,
          reason,
          fromAgentId: ticket.currentAgentId,
          toAgentId: targetAgent?.id ?? null,
          fromQueueId: ticket.currentQueueId,
          toQueueId: targetQueue?.id ?? ticket.currentQueueId ?? null,
          note: body.note.trim() || null,
        },
      },
    });

    if (body.note.trim()) {
      await app.prisma.ticketMessage.create({
        data: {
          id: randomUUID(),
          ticketId: updated.id,
          senderAgentId: targetAgent?.id ?? null,
          direction: 'outbound',
          contentType: 'text',
          body: body.note.trim(),
          senderNameSnapshot: targetAgent?.name ?? accessToken.name,
          rawPayload: {
            chatflowInternalNote: true,
            source: 'external_api_transfer',
          } as Prisma.InputJsonValue,
        },
      });
    }

    app.io.emit('ticket.updated', {
      ticketId: updated.id,
      eventType: 'transferred',
      status: updated.status,
      currentAgentId: updated.currentAgentId,
      currentQueueId: updated.currentQueueId,
      targetUserId: updated.currentAgentId,
      actorUserId,
      actorName: accessToken.name,
      customerName: serializeExternalTicket(updated).customerName,
    });
    app.io.emit('ticket.transferred', {
      ticketId: updated.id,
      targetUserId: updated.currentAgentId,
      actorUserId,
      actorName: accessToken.name,
      customerName: serializeExternalTicket(updated).customerName,
      createdAt: transferEvent.createdAt,
    });

    return reply.code(200).send({
      item: serializeExternalTicket(updated),
    });
  });
};
