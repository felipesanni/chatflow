import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { Prisma, type TicketStatus } from '@prisma/client';
import { requirePermission } from '../../lib/auth-guard.js';
import { apiTokenCanAccessTicket, requireApiAccessToken } from '../../lib/api-token-auth.js';
import type { PermissionMap } from '../../lib/permissions.js';
import {
  ACTIVE_TICKET_STATUSES,
  buildActiveTicketIdentityWhere,
  buildTicketAliasCandidates,
  buildTicketChatIdentity,
  isRecentClosedTicketContinuation,
  normalizeTicketRemoteJid,
  withTicketIdentityLock,
} from '../../lib/ticket-identity.js';
import {
  groupTicketHiddenUsersInclude,
  groupTicketVisibilityWhere,
  isGroupTicketHiddenForViewer,
} from '../../lib/group-ticket-visibility.js';
import {
  CustomerPhoneIdentityConflictError,
  normalizePhoneNumber,
  phoneNumberLookupCandidates,
  resolveCustomerByPhone,
} from '../../lib/customer-phone-identity.js';

const booleanQueryParam = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }

  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }

  return value;
}, z.boolean().optional());

const ticketListQuerySchema = z.object({
  status: z.enum(['open', 'pending', 'closed']).optional(),
  isGroup: booleanQueryParam,
  agentId: z.string().uuid().optional(),
  queueId: z.string().uuid().optional(),
  search: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(500).default(300),
});

const relatedTicketsQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(50).default(25),
});

const createTicketBodySchema = z.object({
  customerName: z.string().trim().min(1).optional(),
  phone: z.string().trim().min(8, 'Informe um telefone valido.'),
  whatsappInstanceId: z.string().uuid('Selecione uma instancia valida.'),
  queueId: z.string().uuid().optional().nullable(),
});

const transferTicketBodySchema = z.object({
  agentId: z.string().uuid().optional().nullable(),
  queueId: z.string().uuid('Selecione uma fila valida.'),
  note: z.string().trim().optional().default(''),
});

const nudgeTicketBodySchema = z.object({
  note: z.string().trim().max(500, 'A observacao deve ter no maximo 500 caracteres.').optional().default(''),
});

const bulkDeleteTicketsBodySchema = z.object({
  ticketIds: z.array(z.string().uuid()).min(1, 'Selecione ao menos um ticket.').max(100, 'Limite de 100 tickets por lote.'),
});

const duplicateTicketsQuerySchema = z.object({
  includeClosed: z.coerce.boolean().optional().default(false),
  limit: z.coerce.number().int().positive().max(1000).default(300),
});

const mergeTicketsBodySchema = z.object({
  primaryTicketId: z.string().uuid(),
  duplicateTicketIds: z.array(z.string().uuid()).min(1, 'Informe ao menos um ticket duplicado.').max(50, 'Limite de 50 tickets por operacao.'),
}).superRefine((value, ctx) => {
  if (value.duplicateTicketIds.includes(value.primaryTicketId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['duplicateTicketIds'],
      message: 'O ticket principal nao pode estar na lista de duplicados.',
    });
  }
});

const closeTicketBodySchema = z.preprocess((value) => {
  if (value == null || value === '') {
    return {};
  }

  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }

  return value;
}, z.object({
  reason: z.string().trim().min(1).optional(),
}));

const updateGroupNameBodySchema = z.object({
  name: z.string().trim().max(120).nullable().optional(),
});

const updateGroupHiddenUsersBodySchema = z.object({
  userIds: z.array(z.string().uuid()).max(500, 'Limite de 500 usuarios por grupo.').default([]),
});

const ticketCustomerSelect = {
  id: true,
  name: true,
  phoneE164: true,
  avatarUrl: true,
  email: true,
  companyName: true,
  companyLinks: {
    where: { isPrimary: true },
    take: 1,
    select: {
      company: {
        select: { name: true, tradeName: true },
      },
    },
  },
  notes: true,
  dashboardExcludedAt: true,
  crmSyncEnabled: true,
  createdAt: true,
  updatedAt: true,
} as const;

class TicketMergeConflictError extends Error {}

function calculateClosedTicketServiceMinutes(ticket: { createdAt: Date; closedAt: Date | null }) {
  if (!ticket.closedAt) {
    return 0;
  }

  return Math.max(0, Math.round((ticket.closedAt.getTime() - ticket.createdAt.getTime()) / 60_000));
}

function buildDuplicateDetectionKey(ticket: {
  whatsappInstanceId: string;
  externalChatId: string;
  externalContactId: string | null;
  isGroup: boolean;
}) {
  const identity = buildTicketChatIdentity({
    remoteJid: ticket.externalChatId,
    phone: ticket.externalContactId,
    isGroup: ticket.isGroup,
  });

  const canonical = identity.canonicalChatId ?? ticket.externalChatId;
  return `${ticket.whatsappInstanceId}:${ticket.isGroup ? 'group' : 'direct'}:${canonical}`;
}

function buildDuplicateGroupSummary(groupKey: string, items: Array<any>) {
  const sortedItems = [...items].sort((a, b) => {
    const statusPriority = (value: TicketStatus) => {
      if (value === 'open') return 0;
      if (value === 'pending') return 1;
      return 2;
    };

    const statusDiff = statusPriority(a.status) - statusPriority(b.status);
    if (statusDiff !== 0) {
      return statusDiff;
    }

    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  const primary = sortedItems[0];

  return {
    key: groupKey,
    primaryTicketId: primary.id,
    canonicalChatId: primary.externalContactId ?? primary.externalChatId,
    whatsappInstanceId: primary.whatsappInstanceId,
    whatsappInstanceName: primary.whatsappInstance.name,
    customerName: (primary.isGroup && typeof primary.title === 'string' && primary.title.trim().length > 0)
      ? primary.title.trim()
      : primary.customerNameSnapshot,
    isGroup: primary.isGroup,
    totalTickets: sortedItems.length,
    items: sortedItems.map((ticket) => ({
      id: ticket.id,
      status: ticket.status,
      externalChatId: ticket.externalChatId,
      externalContactId: ticket.externalContactId,
      customerName: ticket.customerNameSnapshot,
      currentAgentId: ticket.currentAgentId,
      currentQueueId: ticket.currentQueueId,
      unreadCount: ticket.unreadCount,
      updatedAt: ticket.updatedAt,
      createdAt: ticket.createdAt,
    })),
  };
}

async function findOrCreateCustomer(
  prisma: FastifyPluginAsync extends never ? never : any,
  params: { name?: string | null; phoneE164: string },
) {
  const phoneE164 = normalizePhoneNumber(params.phoneE164);
  const resolution = await resolveCustomerByPhone(prisma, phoneE164, {
    createData: {
      id: randomUUID(),
      name: params.name ?? phoneE164 ?? params.phoneE164,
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

  if (resolution.conflict || !resolution.customer) {
    throw new CustomerPhoneIdentityConflictError();
  }

  return resolution.customer;
}

function serializeTicketCustomer(customer: any) {
  if (!customer) return null;

  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phoneE164,
    avatarUrl: customer.avatarUrl,
    email: customer.email,
    companyName: customer.companyName,
    company: customer.companyLinks?.[0]?.company ?? null,
    notes: customer.notes,
    dashboardExcluded: Boolean(customer.dashboardExcludedAt),
    crmSyncEnabled: customer.crmSyncEnabled,
    createdAt: customer.createdAt,
    updatedAt: customer.updatedAt,
    lastTicket: null,
  };
}

async function hydrateTicketCustomers(prisma: any, tickets: any[]) {
  const phoneCandidates = new Set<string>();

  for (const ticket of tickets) {
    if (ticket.isGroup || ticket.customer) continue;

    for (const candidate of phoneNumberLookupCandidates(ticket.externalContactId ?? ticket.externalChatId)) {
      phoneCandidates.add(candidate);
    }
  }

  if (phoneCandidates.size === 0) {
    return tickets;
  }

  const customers = await prisma.customer.findMany({
    where: { phoneE164: { in: Array.from(phoneCandidates) } },
    select: ticketCustomerSelect,
  });
  return tickets.map((ticket) => {
    if (ticket.isGroup || ticket.customer) {
      return ticket;
    }

    const matchingCustomerIds = new Set(phoneNumberLookupCandidates(ticket.externalContactId ?? ticket.externalChatId)
      .flatMap((candidate) => customers
        .filter((customer: any) => customer.phoneE164 === candidate)
        .map((customer: any) => customer.id)));
    const customer = matchingCustomerIds.size === 1
      ? customers.find((item: any) => item.id === [...matchingCustomerIds][0]) ?? null
      : null;

    return customer
      ? { ...ticket, customer, customerId: ticket.customerId ?? customer.id }
      : ticket;
  });
}

function serializeTicket(ticket: any) {
  const manualGroupName = ticket.isGroup && typeof ticket.title === 'string' && ticket.title.trim().length > 0
    ? ticket.title.trim()
    : null;
  const customer = !ticket.isGroup ? ticket.customer ?? null : null;
  const displayName = manualGroupName ?? customer?.name ?? ticket.customerNameSnapshot;
  const rawPreview = typeof ticket.lastMessagePreview === 'string' ? ticket.lastMessagePreview : null;
  const lastMessagePreview = rawPreview && rawPreview.length > 280
    ? `${rawPreview.slice(0, 277)}...`
    : rawPreview;
  const ticketEvents = Array.isArray(ticket.events) ? ticket.events : [];
  const latestNudgeEvent = ticketEvents.find((event: any) => event.eventType === 'nudged') ?? null;
  const latestTransferEvent = ticketEvents.find((event: any) => event.eventType === 'transferred') ?? null;
  const latestTransferMetadata = pickMetadataObject(latestTransferEvent?.metadata);

  return {
    id: ticket.id,
    status: ticket.status,
    customerId: customer?.id ?? ticket.customerId,
    customerName: displayName,
    manualGroupName,
    externalChatId: ticket.externalChatId,
    externalContactId: ticket.externalContactId,
    customerAvatarUrl: customer?.avatarUrl ?? ticket.customerAvatarUrl,
    customer: serializeTicketCustomer(customer),
    lastMessagePreview,
    lastMessageAt: ticket.lastMessageAt,
    unreadCount: ticket.unreadCount,
    closedAt: ticket.closedAt ?? null,
    currentAgent: ticket.currentAgent ? { id: ticket.currentAgent.id, name: ticket.currentAgent.name } : null,
    currentQueue: ticket.currentQueue ? { id: ticket.currentQueue.id, name: ticket.currentQueue.name, color: ticket.currentQueue.color } : null,
    whatsappInstance: { id: ticket.whatsappInstance.id, name: ticket.whatsappInstance.name },
    isGroup: ticket.isGroup,
    latestNudge: latestNudgeEvent
      ? {
          createdAt: latestNudgeEvent.createdAt,
          actorUserId: latestNudgeEvent.actorUserId ?? null,
          actorName: resolveActorName(latestNudgeEvent.actorUser),
        }
      : null,
    latestTransfer: latestTransferEvent
      ? {
          createdAt: latestTransferEvent.createdAt,
          actorUserId: latestTransferEvent.actorUserId ?? null,
          actorName: resolveActorName(latestTransferEvent.actorUser),
          targetUserId: typeof latestTransferMetadata?.toAgentId === 'string'
            ? latestTransferMetadata.toAgentId
            : null,
        }
      : null,
    updatedAt: ticket.updatedAt,
  };
}

function pickMetadataObject(value: Prisma.JsonValue | null | undefined) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function resolveActorName(actorUser?: { email?: string | null; agent?: { name?: string | null } | null } | null) {
  return actorUser?.agent?.name ?? actorUser?.email ?? 'Sistema';
}

function serializeTicketHistoryEvent(event: any) {
  const metadata = pickMetadataObject(event.metadata);

  return {
    id: event.id,
    type: event.eventType,
    createdAt: event.createdAt,
    actorName: resolveActorName(event.actorUser),
    actorUser: event.actorUser
      ? {
          id: event.actorUser.id,
          name: event.actorUser.agent?.name ?? event.actorUser.email,
          email: event.actorUser.email,
        }
      : null,
    summary:
      event.eventType === 'created'
        ? 'Ticket criado'
      : event.eventType === 'accepted'
          ? 'Ticket assumido'
        : event.eventType === 'nudged'
          ? 'Atencao solicitada ao responsavel'
        : event.eventType === 'closed'
            ? 'Ticket encerrado'
            : event.eventType === 'reopened'
              ? metadata?.source === 'incoming_customer_message'
                ? 'Reaberto por nova mensagem do cliente'
                : 'Ticket reaberto'
              : 'Evento registrado',
    reason: typeof metadata?.reason === 'string' ? metadata.reason : null,
    note: typeof metadata?.note === 'string' ? metadata.note : null,
    details: metadata,
  };
}

function serializeTicketHistoryAssignment(assignment: any) {
  return {
    id: assignment.id,
    type: 'transferred',
    createdAt: assignment.createdAt,
    actorName: resolveActorName(assignment.createdByUser),
    actorUser: assignment.createdByUser
      ? {
          id: assignment.createdByUser.id,
          name: assignment.createdByUser.agent?.name ?? assignment.createdByUser.email,
          email: assignment.createdByUser.email,
        }
      : null,
    summary: assignment.toAgent
      ? 'Ticket transferido para outro agente'
      : 'Ticket transferido para fila sem agente',
    reason: assignment.reason ?? null,
    note: null,
    fromAgent: assignment.fromAgent
      ? { id: assignment.fromAgent.id, name: assignment.fromAgent.name }
      : null,
    toAgent: assignment.toAgent
      ? { id: assignment.toAgent.id, name: assignment.toAgent.name }
      : null,
    fromQueue: assignment.fromQueue
      ? { id: assignment.fromQueue.id, name: assignment.fromQueue.name, color: assignment.fromQueue.color }
      : null,
    toQueue: assignment.toQueue
      ? { id: assignment.toQueue.id, name: assignment.toQueue.name, color: assignment.toQueue.color }
      : null,
  };
}

function canViewTicket(
  viewerId: string,
  viewerRole: 'admin' | 'agent',
  permissions: PermissionMap,
  viewerQueueIds: string[],
  ticket: {
    currentAgentId: string | null;
    currentQueueId: string | null;
    status?: string | null;
    isGroup?: boolean | null;
    hiddenForUsers?: Array<{ userId: string }>;
  },
  allowRelatedHistory = false,
) {
  if (ticket.status === 'closed' && !permissions['tickets.closedView'] && !allowRelatedHistory) {
    return false;
  }

  if (ticket.isGroup) {
    return permissions['tickets.groups'] && !isGroupTicketHiddenForViewer(ticket, { id: viewerId, role: viewerRole });
  }

  // Closed tickets are read-only archive entries. The explicit archive
  // permission or a validated related-history scope grants access regardless
  // of the active assignment or queue; management/reply permissions remain
  // unchanged elsewhere.
  if (ticket.status === 'closed' && (permissions['tickets.closedView'] || allowRelatedHistory)) {
    return true;
  }

  if (permissions['tickets.viewAll']) {
    return true;
  }

  if (ticket.currentAgentId === viewerId) {
    return true;
  }

  const canViewOtherUsers = permissions['tickets.viewOthers'];
  const isQueueScoped = ticket.currentQueueId ? viewerQueueIds.includes(ticket.currentQueueId) : false;

  if (ticket.currentQueueId) {
    if (!isQueueScoped) {
      return false;
    }

    return ticket.currentAgentId === null || canViewOtherUsers;
  }

  if (!permissions['tickets.viewUnassigned']) {
    return false;
  }

  return ticket.currentAgentId === null || canViewOtherUsers;
}

function canManageTicket(viewerId: string, ticket: { currentAgentId: string | null; isGroup?: boolean | null }) {
  if (ticket.isGroup) {
    return false;
  }

  return ticket.currentAgentId === viewerId;
}

function canTransferTicket(
  viewerId: string,
  permissions: PermissionMap,
  ticket: { currentAgentId: string | null; isGroup?: boolean | null },
) {
  if (ticket.isGroup) {
    return false;
  }

  if (ticket.currentAgentId === viewerId || ticket.currentAgentId === null) {
    return permissions['tickets.transfer'];
  }

  return permissions['tickets.transferOthers'];
}

function canNudgeTicket(
  viewerId: string,
  permissions: PermissionMap,
  ticket: { currentAgentId: string | null; isGroup?: boolean | null; status?: string | null },
) {
  if (ticket.isGroup) {
    return false;
  }

  if (ticket.status === 'closed') {
    return false;
  }

  if (!ticket.currentAgentId) {
    return false;
  }

  if (ticket.currentAgentId === viewerId) {
    return false;
  }

  return permissions['tickets.nudge'];
}

function canCloseTicket(
  viewerId: string,
  permissions: PermissionMap,
  ticket: { currentAgentId: string | null; isGroup?: boolean | null },
) {
  if (ticket.isGroup) {
    return false;
  }

  if (ticket.currentAgentId === viewerId) {
    return permissions['tickets.close'];
  }

  return permissions['tickets.closeWithoutAccept'];
}

export const ticketRoutes: FastifyPluginAsync = async (app) => {
  app.get('/tickets/duplicates', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.bulkDelete');
    if (!access) return;

    const query = duplicateTicketsQuerySchema.parse(request.query);
    const items = await app.prisma.ticket.findMany({
      where: query.includeClosed
        ? undefined
        : {
            status: { in: [...ACTIVE_TICKET_STATUSES] },
          },
      select: {
        id: true,
        whatsappInstanceId: true,
        externalChatId: true,
        externalContactId: true,
        title: true,
        customerNameSnapshot: true,
        status: true,
        unreadCount: true,
        isGroup: true,
        lastMessageAt: true,
        currentAgentId: true,
        currentQueueId: true,
        createdAt: true,
        updatedAt: true,
        whatsappInstance: {
          select: {
            name: true,
          },
        },
      },
      orderBy: [
        { lastMessageAt: 'desc' },
        { updatedAt: 'desc' },
      ],
      take: query.limit,
    });

    const grouped = new Map<string, Array<(typeof items)[number]>>();
    for (const ticket of items) {
      const groupKey = buildDuplicateDetectionKey(ticket);
      const current = grouped.get(groupKey) ?? [];
      current.push(ticket);
      grouped.set(groupKey, current);
    }

    const duplicates = Array.from(grouped.entries())
      .filter(([, groupItems]) => groupItems.length > 1)
      .map(([groupKey, groupItems]) => buildDuplicateGroupSummary(groupKey, groupItems))
      .sort((a, b) => {
        const aUpdated = Math.max(...a.items.map((item) => new Date(item.updatedAt).getTime()));
        const bUpdated = Math.max(...b.items.map((item) => new Date(item.updatedAt).getTime()));
        return bUpdated - aUpdated;
      });

    return {
      items: duplicates,
      totalGroups: duplicates.length,
      scannedTickets: items.length,
    };
  });

  app.get('/tickets', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.view');
    if (!access) return;
    const session = access.session;

    const query = ticketListQuerySchema.parse(request.query);
    if (
      !access.permissions['tickets.viewAll']
      && !access.permissions['tickets.viewOthers']
      && query.agentId
      && query.agentId !== session.userId
    ) {
      return {
        items: [],
        filters: query,
        viewer: {
          id: session.userId,
          role: session.role,
        },
      };
    }

    const visibilityFilters = [
      ...(access.permissions['tickets.groups']
        ? [{
            isGroup: true,
          }]
        : []),
      { currentAgentId: session.userId, isGroup: false },
      ...(access.queueIds.length > 0
        ? [{
            isGroup: false,
            ...(access.permissions['tickets.viewOthers']
              ? {}
              : { currentAgentId: null }),
            currentQueueId: { in: access.queueIds },
          }]
        : []),
      ...(access.permissions['tickets.viewUnassigned']
        ? [{
            isGroup: false,
            ...(access.permissions['tickets.viewOthers']
              ? {}
              : { currentAgentId: null }),
            currentQueueId: null,
          }]
        : []),
    ];
    const canViewClosedArchive = query.status === 'closed' && access.permissions['tickets.closedView'];

    const where = {
      status: query.status,
      isGroup: query.isGroup,
      currentAgentId: access.permissions['tickets.viewAll']
        ? query.agentId
        : access.permissions['tickets.viewOthers']
          ? query.agentId
          : query.agentId === session.userId
            ? query.agentId
            : undefined,
      currentQueueId: query.queueId,
      AND: [
        ...(!access.permissions['tickets.closedView']
          ? [{
              status: { in: ['open', 'pending'] as TicketStatus[] },
            }]
          : []),
        ...(!access.permissions['tickets.viewAll'] && !canViewClosedArchive
          ? [{
              OR: visibilityFilters,
            }]
          : []),
        groupTicketVisibilityWhere({ id: session.userId, role: access.user.role }),
        ...(query.search
          ? [{
              OR: [
                { customerNameSnapshot: { contains: query.search, mode: 'insensitive' as const } },
                { title: { contains: query.search, mode: 'insensitive' as const } },
                { externalChatId: { contains: query.search, mode: 'insensitive' as const } },
                { lastMessagePreview: { contains: query.search, mode: 'insensitive' as const } },
                { customer: { name: { contains: query.search, mode: 'insensitive' as const } } },
                { customer: { companyName: { contains: query.search, mode: 'insensitive' as const } } },
                { customer: { email: { contains: query.search, mode: 'insensitive' as const } } },
                { customer: { phoneE164: { contains: query.search } } },
              ],
            }]
          : []),
      ],
    };

    const items = await app.prisma.ticket.findMany({
      where,
      include: {
        customer: {
          select: ticketCustomerSelect,
        },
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
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
        events: {
          where: { eventType: { in: ['nudged', 'transferred'] } },
          orderBy: { createdAt: 'desc' },
          take: 4,
          include: {
            actorUser: {
              select: {
                id: true,
                email: true,
                agent: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: [
        { lastMessageAt: 'desc' },
        { updatedAt: 'desc' },
      ],
      take: query.limit,
    });

    const hydratedItems = await hydrateTicketCustomers(app.prisma, items);

    return {
      items: hydratedItems.map(serializeTicket),
      filters: query,
      viewer: {
        id: session.userId,
        role: session.role,
      },
    };
  });

  app.get('/tickets/:ticketId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.view');
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        customer: true,
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
        whatsAppClickAttributions: {
          orderBy: { receivedAt: 'desc' },
          take: 5,
          select: {
            buttonId: true,
            entryPage: true,
            clickPage: true,
            firstTouch: true,
            lastTouch: true,
            occurredAt: true,
            receivedAt: true,
          },
        },
        events: {
          where: { eventType: { in: ['nudged', 'transferred'] } },
          orderBy: { createdAt: 'desc' },
          take: 4,
          include: {
            actorUser: {
              include: {
                agent: true,
              },
            },
          },
        },
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, ticket)) {
      return reply.forbidden('Voce nao possui permissao para visualizar este ticket.');
    }

    return {
      item: {
        id: ticket.id,
        status: ticket.status,
        customerName: (ticket.isGroup && typeof ticket.title === 'string' && ticket.title.trim().length > 0)
          ? ticket.title.trim()
          : ticket.customer?.name ?? ticket.customerNameSnapshot,
        manualGroupName: ticket.isGroup && typeof ticket.title === 'string' && ticket.title.trim().length > 0
          ? ticket.title.trim()
          : null,
        externalChatId: ticket.externalChatId,
        externalContactId: ticket.externalContactId,
        customerAvatarUrl: ticket.customerAvatarUrl,
        lastMessagePreview: ticket.lastMessagePreview,
        lastMessageAt: ticket.lastMessageAt,
        unreadCount: ticket.unreadCount,
        closedReason: ticket.closedReason,
        isGroup: ticket.isGroup,
        customer: ticket.customer,
        currentAgent: ticket.currentAgent,
        currentQueue: ticket.currentQueue ? { ...ticket.currentQueue, color: ticket.currentQueue.color } : null,
        whatsappInstance: ticket.whatsappInstance,
        whatsAppAttributions: ticket.whatsAppClickAttributions,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      },
      viewer: {
        id: session.userId,
        role: session.role,
      },
    };
  });

  app.get('/tickets/:ticketId/related', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.relatedHistory');
    if (!access) return;
    if (!access.permissions['tickets.view']) {
      return reply.forbidden('A permissao de visualizar tickets e necessaria para consultar o historico relacionado.');
    }
    const session = access.session;
    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const query = relatedTicketsQuerySchema.parse(request.query ?? {});

    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        customerId: true,
        customerNameSnapshot: true,
        title: true,
        externalChatId: true,
        externalContactId: true,
        whatsappInstanceId: true,
        status: true,
        isGroup: true,
        currentAgentId: true,
        currentQueueId: true,
        createdAt: true,
        events: {
          where: { eventType: 'reopened' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            createdAt: true,
            metadata: true,
          },
        },
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, currentTicket, true)) {
      return reply.forbidden('Voce nao possui permissao para visualizar este ticket.');
    }

    if (currentTicket.isGroup) {
      return {
        item: {
          id: currentTicket.id,
          customerName: currentTicket.title?.trim() || currentTicket.customerNameSnapshot,
        },
        items: [],
        pagination: {
          limit: query.limit,
          hasMore: false,
        },
      };
    }

    const identityFilters: Prisma.TicketWhereInput[] = [
      {
        whatsappInstanceId: currentTicket.whatsappInstanceId,
        externalChatId: currentTicket.externalChatId,
      },
    ];

    if (currentTicket.externalContactId) {
      identityFilters.push({
        whatsappInstanceId: currentTicket.whatsappInstanceId,
        externalContactId: currentTicket.externalContactId,
      });
    }

    if (currentTicket.customerId) {
      identityFilters.push({ customerId: currentTicket.customerId });
    }

    const relatedTickets = await app.prisma.ticket.findMany({
      where: {
        id: { not: currentTicket.id },
        isGroup: false,
        OR: identityFilters,
      },
      select: {
        id: true,
        status: true,
        closedAt: true,
        customerId: true,
        customer: {
          select: ticketCustomerSelect,
        },
        customerNameSnapshot: true,
        title: true,
        externalChatId: true,
        externalContactId: true,
        whatsappInstanceId: true,
        customerAvatarUrl: true,
        lastMessagePreview: true,
        lastMessageAt: true,
        unreadCount: true,
        isGroup: true,
        updatedAt: true,
        currentAgentId: true,
        currentQueueId: true,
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
      orderBy: [
        { updatedAt: 'desc' },
        { id: 'desc' },
      ],
      take: query.limit + 1,
    });

    const hydratedRelatedTickets = await hydrateTicketCustomers(app.prisma, relatedTickets);
    const visibleTickets = hydratedRelatedTickets
      .filter((ticket) => canViewTicket(
        session.userId,
        access.user.role,
        access.permissions,
        access.queueIds,
        ticket,
        true,
      ));
    const pageItems = visibleTickets.slice(0, query.limit);

    const latestReopenEvent = currentTicket.events[0] ?? null;
    const latestReopenMetadata = pickMetadataObject(latestReopenEvent?.metadata);
    const continuationStartAt = latestReopenMetadata?.source === 'incoming_customer_message'
      ? latestReopenEvent.createdAt
      : currentTicket.createdAt;
    const currentIdentityKey = buildDuplicateDetectionKey(currentTicket);
    const items = pageItems.map((ticket) => {
      const closedAt = ticket.closedAt instanceof Date ? ticket.closedAt : null;
      const possibleContinuation =
        currentTicket.status !== 'closed'
        && !currentTicket.isGroup
        && ticket.status === 'closed'
        && ticket.whatsappInstanceId === currentTicket.whatsappInstanceId
        && buildDuplicateDetectionKey(ticket) === currentIdentityKey
        && isRecentClosedTicketContinuation(closedAt, continuationStartAt);

      return {
        ...serializeTicket(ticket),
        possibleContinuation,
      };
    });

    return {
      item: {
        id: currentTicket.id,
        customerName: currentTicket.title?.trim() || currentTicket.customerNameSnapshot,
      },
      items,
      pagination: {
        limit: query.limit,
        hasMore: visibleTickets.length > query.limit,
      },
    };
  });

  app.get('/tickets/:ticketId/history', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.view');
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, ticket)) {
      return reply.forbidden('Voce nao possui permissao para visualizar este ticket.');
    }

    const [events, assignments] = await Promise.all([
      app.prisma.ticketEvent.findMany({
        where: {
          ticketId: ticket.id,
          eventType: { in: ['created', 'accepted', 'nudged', 'closed', 'reopened'] },
        },
        include: {
          actorUser: {
            select: {
              id: true,
              email: true,
              agent: {
                select: {
                  name: true,
                },
              },
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      }),
      app.prisma.ticketAssignment.findMany({
        where: {
          ticketId: ticket.id,
        },
        include: {
          createdByUser: {
            select: {
              id: true,
              email: true,
              agent: {
                select: {
                  name: true,
                },
              },
            },
          },
          fromAgent: {
            select: {
              id: true,
              name: true,
            },
          },
          toAgent: {
            select: {
              id: true,
              name: true,
            },
          },
          fromQueue: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
          toQueue: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      }),
    ]);

    const items = [
      ...assignments.map((assignment) => serializeTicketHistoryAssignment(assignment)),
      ...events.map((event) => serializeTicketHistoryEvent(event)),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      item: {
        id: ticket.id,
        customerName: (ticket.isGroup && typeof ticket.title === 'string' && ticket.title.trim().length > 0)
          ? ticket.title.trim()
          : ticket.customerNameSnapshot,
      },
      items,
    };
  });

  app.patch('/tickets/:ticketId/group-name', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.view');
    if (!access) return;
    const session = access.session;
    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const body = updateGroupNameBodySchema.parse(request.body ?? {});

    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!currentTicket.isGroup) {
      return reply.badRequest('Somente grupos aceitam apelido manual.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, currentTicket)) {
      return reply.forbidden('Voce nao possui permissao para editar este grupo.');
    }

    const normalizedName = typeof body.name === 'string' && body.name.trim().length > 0
      ? body.name.trim()
      : null;

    const ticket = await app.prisma.ticket.update({
      where: { id: params.ticketId },
      data: {
        title: normalizedName,
      },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
      },
    });

    await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: ticket.id,
        eventType: 'assigned',
        actorUserId: session.userId,
        metadata: {
          action: 'group_name_updated',
          manualGroupName: normalizedName,
        },
      },
    });

    app.io.emit('ticket.updated', {
      ticketId: ticket.id,
      status: ticket.status,
      currentAgentId: ticket.currentAgentId,
      currentQueueId: ticket.currentQueueId,
    });

    return {
      item: serializeTicket(ticket),
    };
  });

  app.get('/tickets/:ticketId/group-hidden-users', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.groups');
    if (!access) return;

    if (access.user.role !== 'admin') {
      return reply.forbidden('Apenas administradores podem gerenciar a visibilidade de grupos.');
    }

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        isGroup: true,
        hiddenForUsers: {
          include: {
            user: {
              select: {
                id: true,
                email: true,
                role: true,
                status: true,
                agent: {
                  select: {
                    name: true,
                  },
                },
              },
            },
            hiddenByUser: {
              select: {
                id: true,
                email: true,
                agent: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: {
            hiddenAt: 'desc',
          },
        },
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!ticket.isGroup) {
      return reply.badRequest('A visibilidade por usuario esta disponivel somente para grupos.');
    }

    return {
      items: ticket.hiddenForUsers.map((item) => ({
        userId: item.userId,
        hiddenAt: item.hiddenAt,
        user: {
          id: item.user.id,
          email: item.user.email,
          name: item.user.agent?.name ?? item.user.email,
          role: item.user.role,
          status: item.user.status,
        },
        hiddenBy: item.hiddenByUser
          ? {
              id: item.hiddenByUser.id,
              email: item.hiddenByUser.email,
              name: item.hiddenByUser.agent?.name ?? item.hiddenByUser.email,
            }
          : null,
      })),
    };
  });

  app.put('/tickets/:ticketId/group-hidden-users', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.groups');
    if (!access) return;

    if (access.user.role !== 'admin') {
      return reply.forbidden('Apenas administradores podem gerenciar a visibilidade de grupos.');
    }

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const body = updateGroupHiddenUsersBodySchema.parse(request.body ?? {});
    const uniqueUserIds = Array.from(new Set(body.userIds));

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        isGroup: true,
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!ticket.isGroup) {
      return reply.badRequest('A visibilidade por usuario esta disponivel somente para grupos.');
    }

    const users = uniqueUserIds.length > 0
      ? await app.prisma.user.findMany({
          where: {
            id: { in: uniqueUserIds },
            role: 'agent',
          },
          select: {
            id: true,
          },
        })
      : [];
    const validUserIds = users.map((user) => user.id);

    if (validUserIds.length !== uniqueUserIds.length) {
      return reply.badRequest('Informe apenas usuarios agentes validos. Administradores nao podem ser ocultados.');
    }

    await app.prisma.$transaction(async (tx) => {
      await tx.ticketGroupHiddenUser.deleteMany({
        where: {
          ticketId: ticket.id,
          userId: {
            notIn: validUserIds,
          },
        },
      });

      if (validUserIds.length > 0) {
        await tx.ticketGroupHiddenUser.createMany({
          data: validUserIds.map((userId) => ({
            ticketId: ticket.id,
            userId,
            hiddenByUserId: access.session.userId,
          })),
          skipDuplicates: true,
        });
      }
    });

    app.io.emit('ticket.updated', {
      ticketId: ticket.id,
      groupVisibilityUpdated: true,
    });

    return reply.code(200).send({
      item: {
        ticketId: ticket.id,
        hiddenUserIds: validUserIds,
      },
    });
  });


  app.post('/tickets', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.reply');
    if (!access) return;
    const session = access.session;

    const body = createTicketBodySchema.parse(request.body ?? {});
    const normalizedPhone = normalizePhoneNumber(body.phone);

    if (!normalizedPhone || !normalizedPhone.startsWith('55')) {
      return reply.badRequest('Informe um telefone valido.');
    }

    const instance = await app.prisma.whatsAppInstance.findUnique({
      where: { id: body.whatsappInstanceId },
    });

    if (!instance) {
      return reply.badRequest('Instancia nao encontrada.');
    }

    const queueId = body.queueId ?? instance.defaultQueueId ?? null;
    if (queueId) {
      const queue = await app.prisma.queue.findUnique({ where: { id: queueId } });
      if (!queue) {
        return reply.badRequest('Fila nao encontrada.');
      }
    }

    const remoteJid = normalizeTicketRemoteJid(normalizedPhone);
    const chatIdentity = buildTicketChatIdentity({
      remoteJid,
      phone: normalizedPhone,
      isGroup: false,
    });
    const aliasCandidates = buildTicketAliasCandidates({
      remoteJid,
      canonicalChatId: chatIdentity.canonicalChatId ?? remoteJid,
      contactId: chatIdentity.contactId ?? normalizedPhone,
    });

    const result = await withTicketIdentityLock(app.prisma, {
      whatsappInstanceId: instance.id,
      canonicalChatId: chatIdentity.canonicalChatId ?? remoteJid,
    }, async (tx) => {
      const existingTicket = await tx.ticket.findFirst({
        where: buildActiveTicketIdentityWhere(instance.id, chatIdentity),
        include: {
          customer: true,
          currentAgent: true,
          currentQueue: true,
          whatsappInstance: true,
        },
        orderBy: {
          updatedAt: 'desc',
        },
      });

      if (existingTicket) {
        return {
          item: existingTicket,
          created: false,
        };
      }

      const customer = await findOrCreateCustomer(tx, {
        name: body.customerName ?? null,
        phoneE164: normalizedPhone,
      });
      const customerName = customer.crmContactId || customer.isNameManuallySet
        ? customer.name
        : body.customerName ?? customer.name ?? normalizedPhone;

      const ticket = await tx.ticket.create({
        data: {
          id: randomUUID(),
          customerId: customer.id,
          whatsappInstanceId: instance.id,
          currentAgentId: session.userId,
          currentQueueId: queueId,
          externalChatId: chatIdentity.canonicalChatId ?? remoteJid,
          externalContactId: chatIdentity.contactId ?? normalizedPhone,
          customerNameSnapshot: customerName,
          status: 'open',
          unreadCount: 0,
          isGroup: false,
        },
        include: {
          customer: true,
          currentAgent: true,
          currentQueue: true,
          whatsappInstance: true,
        },
      });

      await tx.ticketEvent.create({
        data: {
          id: randomUUID(),
          ticketId: ticket.id,
          eventType: 'created',
          actorUserId: session.userId,
          metadata: {
            source: 'manual',
            createdBy: session.userId,
          },
        },
      });

      return {
        item: ticket,
        created: true,
      };
    }).catch((error: unknown) => {
      if (error instanceof CustomerPhoneIdentityConflictError) return null;
      throw error;
    });

    if (!result) {
      return reply.conflict('Este telefone corresponde a mais de um contato ligado ao CRM. Resolva o vínculo do contato antes de abrir o ticket.');
    }

    for (const alias of aliasCandidates) {
      await app.prisma.ticketChatAlias.upsert({
        where: {
          whatsappInstanceId_alias: {
            whatsappInstanceId: instance.id,
            alias,
          },
        },
        create: {
          id: randomUUID(),
          whatsappInstanceId: instance.id,
          ticketId: result.item.id,
          alias,
          lastSeenAt: new Date(),
        },
        update: {
          ticketId: result.item.id,
          lastSeenAt: new Date(),
        },
      });
    }

    if (result.created) {
      app.io.emit('ticket.updated', {
        ticketId: result.item.id,
        status: result.item.status,
        currentAgentId: result.item.currentAgentId,
        currentQueueId: result.item.currentQueueId,
      });
    }

    return reply.code(result.created ? 201 : 200).send({
      item: serializeTicket(result.item),
      created: result.created,
    });
  });

  app.post('/tickets/:ticketId/accept', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.accept');
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, currentTicket)) {
      return reply.forbidden('Voce nao possui permissao para assumir este ticket.');
    }

    if (currentTicket.isGroup) {
      return reply.badRequest('Grupos do WhatsApp nao precisam ser assumidos.');
    }

    if (currentTicket.currentAgentId && currentTicket.currentAgentId !== session.userId) {
      return reply.forbidden('Este ticket ja foi assumido por outro agente.');
    }

    const ticket = await app.prisma.ticket.update({
      where: { id: params.ticketId },
      data: {
        currentAgentId: session.userId,
        status: 'open',
        unreadCount: 0,
      },
      include: {
        currentAgent: true,
      },
    });

    await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: ticket.id,
        eventType: 'accepted',
        actorUserId: session.userId,
        metadata: { acceptedBy: session.userId },
      },
    });

    app.io.emit('ticket.updated', { ticketId: ticket.id, status: ticket.status, currentAgentId: ticket.currentAgentId });

    return {
      item: ticket,
    };
  });

  app.post('/tickets/:ticketId/close', async (request, reply) => {
    const access = await requirePermission(app, request, reply, ['tickets.close', 'tickets.closeWithoutAccept']);
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const parsedBody = closeTicketBodySchema.parse(request.body);
    const reason = parsedBody.reason ?? 'Encerrado pelo agente';
      const currentTicket = await app.prisma.ticket.findUnique({
        where: { id: params.ticketId },
        select: { id: true, currentAgentId: true, isGroup: true },
      });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

      if (!canCloseTicket(session.userId, access.permissions, currentTicket)) {
        return reply.forbidden('Voce nao possui permissao para encerrar este ticket sem assumi-lo.');
      }

    const ticket = await app.prisma.ticket.update({
      where: { id: params.ticketId },
      data: {
        status: 'closed',
        closedReason: reason,
        closedAt: new Date(),
      },
    });

    await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: ticket.id,
        eventType: 'closed',
        actorUserId: session.userId,
        metadata: { reason },
      },
    });

    app.io.emit('ticket.closed', { ticketId: ticket.id });

    return {
      item: ticket,
    };
  });

  app.post('/tickets/:ticketId/reopen', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.close');
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        currentAgentId: true,
        status: true,
        whatsappInstanceId: true,
        externalChatId: true,
        customerNameSnapshot: true,
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (session.role !== 'admin' && !canManageTicket(session.userId, currentTicket)) {
      return reply.forbidden('Apenas o agente responsavel pode reabrir este ticket.');
    }

    const conflictingOpenTicket = await app.prisma.ticket.findFirst({
      where: {
        id: { not: currentTicket.id },
        whatsappInstanceId: currentTicket.whatsappInstanceId,
        externalChatId: currentTicket.externalChatId,
        status: { in: ['open', 'pending'] },
      },
      select: {
        id: true,
        status: true,
        customerNameSnapshot: true,
      },
      orderBy: {
        updatedAt: 'desc',
      },
    });

    if (conflictingOpenTicket) {
      return reply.code(409).send({
        message: `Nao foi possivel reabrir porque ja existe outro ticket ${conflictingOpenTicket.status === 'open' ? 'aberto' : 'aguardando'} para este mesmo contato.`,
        conflict: {
          ticketId: conflictingOpenTicket.id,
          status: conflictingOpenTicket.status,
          customerName: conflictingOpenTicket.customerNameSnapshot,
        },
      });
    }

    const ticket = await app.prisma.ticket.update({
      where: { id: params.ticketId },
      data: {
        status: 'open',
        closedReason: null,
        closedAt: null,
      },
    });

    await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: ticket.id,
        eventType: 'reopened',
        actorUserId: session.userId,
        metadata: Prisma.JsonNull,
      },
    });

    app.io.emit('ticket.updated', { ticketId: ticket.id });

    return {
      item: ticket,
    };
  });

  app.post('/tickets/:ticketId/nudge', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.nudge');
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const body = nudgeTicketBodySchema.parse(request.body ?? {});

    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, currentTicket)) {
      return reply.forbidden('Voce nao possui permissao para visualizar este ticket.');
    }

    if (!canNudgeTicket(session.userId, access.permissions, currentTicket)) {
      return reply.forbidden('Voce nao possui permissao para chamar a atencao neste ticket.');
    }

    const trimmedNote = body.note.trim();
    const actorUser = await app.prisma.user.findUnique({
      where: { id: session.userId },
      select: {
        email: true,
        agent: {
          select: {
            name: true,
          },
        },
      },
    });
    const actorName = actorUser?.agent?.name ?? actorUser?.email ?? session.email;

    const nudgeEvent = await app.prisma.ticketEvent.create({
      data: {
        id: randomUUID(),
        ticketId: currentTicket.id,
        eventType: 'nudged',
        actorUserId: session.userId,
        metadata: {
          targetAgentId: currentTicket.currentAgentId,
          note: trimmedNote || null,
        },
      },
    });

    app.io.emit('ticket.updated', {
      ticketId: currentTicket.id,
      status: currentTicket.status,
      currentAgentId: currentTicket.currentAgentId,
    });
    app.io.emit('ticket.nudged', {
      ticketId: currentTicket.id,
      targetUserId: currentTicket.currentAgentId,
      actorUserId: session.userId,
      actorName,
      customerName: currentTicket.customerNameSnapshot,
      createdAt: nudgeEvent.createdAt,
      note: trimmedNote || null,
    });

    return {
      ok: true,
      ticketId: currentTicket.id,
      targetUserId: currentTicket.currentAgentId,
      createdAt: nudgeEvent.createdAt,
      note: trimmedNote || null,
    };
  });

  app.post('/tickets/:ticketId/transfer', async (request, reply) => {
    const access = await requirePermission(app, request, reply, ['tickets.transfer', 'tickets.transferOthers']);
    if (!access) return;
    const session = access.session;

    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);
    const body = transferTicketBodySchema.parse(request.body ?? {});

    const currentTicket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
      },
    });

    if (!currentTicket) {
      return reply.notFound('Ticket nao encontrado.');
    }

      if (!canTransferTicket(session.userId, access.permissions, currentTicket)) {
        return reply.forbidden('Voce nao possui permissao para transferir este ticket.');
      }

    if (body.agentId) {
      const targetAgent = await app.prisma.agent.findUnique({
        where: { id: body.agentId },
        select: {
          id: true,
          isBotAgent: true,
          queueLinks: {
            select: {
              queueId: true,
            },
          },
        },
      });

      if (!targetAgent) {
        return reply.badRequest('Agente de destino nao encontrado.');
      }

      if (targetAgent.isBotAgent) {
        return reply.badRequest('Agente de automacao nao pode ser usado em transferencias manuais.');
      }

      const agentQueueIds = new Set(targetAgent.queueLinks.map((item: { queueId: string }) => item.queueId));
      if (!agentQueueIds.has(body.queueId)) {
        return reply.badRequest('Selecione uma fila vinculada ao agente de destino.');
      }
    }

    const targetQueue = await app.prisma.queue.findUnique({
      where: { id: body.queueId },
      select: { id: true, isBotQueue: true },
    });

    if (!targetQueue) {
      return reply.badRequest('Fila de destino nao encontrada.');
    }

    if (targetQueue.isBotQueue) {
      return reply.badRequest('Fila de automacao nao pode ser usada em transferencias manuais.');
    }

    const reason = body.agentId
      ? 'Transferencia manual'
      : 'Transferencia para fila sem agente definido';
    const actorUser = await app.prisma.user.findUnique({
      where: { id: session.userId },
      select: {
        email: true,
        agent: {
          select: {
            name: true,
          },
        },
      },
    });
    const actorName = actorUser?.agent?.name ?? actorUser?.email ?? session.email;

    const ticket = await app.prisma.ticket.update({
      where: { id: params.ticketId },
      data: {
        currentAgentId: body.agentId ?? null,
        currentQueueId: body.queueId,
        status: body.agentId ? 'open' : 'pending',
      },
      include: {
        currentAgent: true,
        currentQueue: true,
        whatsappInstance: true,
      },
    });

    await app.prisma.ticketAssignment.create({
      data: {
        id: randomUUID(),
        ticketId: ticket.id,
        fromAgentId: currentTicket.currentAgentId,
        toAgentId: body.agentId ?? null,
        fromQueueId: currentTicket.currentQueueId,
        toQueueId: body.queueId,
        reason,
        createdByUserId: session.userId,
      },
    });

      const transferEvent = await app.prisma.ticketEvent.create({
        data: {
          id: randomUUID(),
          ticketId: ticket.id,
          eventType: 'transferred',
        actorUserId: session.userId,
        metadata: {
            reason,
            fromAgentId: currentTicket.currentAgentId,
            toAgentId: body.agentId ?? null,
            fromQueueId: currentTicket.currentQueueId,
            toQueueId: body.queueId,
            note: body.note.trim() || null,
          },
        },
      });

      if (body.note.trim()) {
        const internalNote = await app.prisma.ticketMessage.create({
          data: {
            id: randomUUID(),
            ticketId: ticket.id,
            senderAgentId: session.userId,
            direction: 'outbound',
            contentType: 'text',
            body: body.note.trim(),
            senderNameSnapshot: currentTicket.currentAgent?.name ?? session.email,
            rawPayload: {
              chatflowInternalNote: true,
              source: 'ticket_transfer',
            } as Prisma.InputJsonValue,
          },
        });

        app.io.emit('message.created', {
          ticketId: ticket.id,
          messageId: internalNote.id,
          direction: internalNote.direction,
        });
      }

      app.io.emit('ticket.updated', {
        ticketId: ticket.id,
        eventType: 'transferred',
        status: ticket.status,
        currentAgentId: ticket.currentAgentId,
        currentQueueId: ticket.currentQueueId,
        targetUserId: ticket.currentAgentId,
        actorUserId: session.userId,
        actorName,
        customerName: serializeTicket(ticket).customerName,
      });
      app.io.emit('ticket.transferred', {
        ticketId: ticket.id,
        targetUserId: ticket.currentAgentId,
        actorUserId: session.userId,
        actorName,
        customerName: serializeTicket(ticket).customerName,
        createdAt: transferEvent.createdAt,
      });

    return {
      item: serializeTicket(ticket),
    };
  });

  app.post('/tickets/bulk-delete', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.bulkDelete');
    if (!access) return;
    const session = access.session;
    const body = bulkDeleteTicketsBodySchema.parse(request.body ?? {});

    const tickets = await app.prisma.ticket.findMany({
      where: {
        id: { in: body.ticketIds },
      },
      select: {
        id: true,
        currentAgentId: true,
        currentQueueId: true,
        isGroup: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    const allowedIds = tickets
      .filter((ticket) => canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, ticket))
      .map((ticket) => ticket.id);

    if (allowedIds.length === 0) {
      return reply.forbidden('Nenhum dos tickets selecionados pode ser apagado por este usuário.');
    }

    await app.prisma.ticket.deleteMany({
      where: {
        id: { in: allowedIds },
      },
    });

    app.io.emit('ticket.updated', {
      bulkDeletedTicketIds: allowedIds,
    });

    return reply.code(201).send({
      deletedCount: allowedIds.length,
      deletedTicketIds: allowedIds,
    });
  });

  app.post('/tickets/:ticketId/delete', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'tickets.bulkDelete');
    if (!access) return;
    const session = access.session;
    const params = z.object({ ticketId: z.string().uuid() }).parse(request.params);

    const ticket = await app.prisma.ticket.findUnique({
      where: { id: params.ticketId },
      select: {
        id: true,
        currentAgentId: true,
        currentQueueId: true,
        isGroup: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(session.userId),
      },
    });

    if (!ticket) {
      return reply.notFound('Ticket nao encontrado.');
    }

    if (!canViewTicket(session.userId, access.user.role, access.permissions, access.queueIds, ticket)) {
      return reply.forbidden('Voce nao possui permissao para apagar este ticket.');
    }

    await app.prisma.ticket.delete({
      where: { id: ticket.id },
    });

    app.io.emit('ticket.updated', {
      deletedTicketId: ticket.id,
    });

    return reply.code(201).send({
      deletedTicketId: ticket.id,
    });
  });

  const mergeTicketsHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
    externalContext?: {
      tokenId: string;
      tokenName: string;
      createdByUserId: string | null;
      allowedQueueIds: string[];
      allowedAgentIds: string[];
      allowedInstanceIds: string[];
    },
  ) => {
    let internalAccess: NonNullable<Awaited<ReturnType<typeof requirePermission>>> | null = null;

    if (!externalContext) {
      internalAccess = await requirePermission(app, request, reply, 'tickets.merge');
      if (!internalAccess) return;
      if (!internalAccess.permissions['tickets.view']) {
        return reply.forbidden('A permissao de visualizar tickets e necessaria para combinar atendimentos.');
      }
      if (!internalAccess.permissions['tickets.relatedHistory']) {
        return reply.forbidden('A permissao de consultar o historico relacionado e necessaria para combinar atendimentos.');
      }
    }

    const actorUserId = externalContext?.createdByUserId ?? internalAccess?.session.userId ?? null;
    const body = mergeTicketsBodySchema.parse(request.body ?? {});

    const tickets = await app.prisma.ticket.findMany({
      where: {
        id: {
          in: [body.primaryTicketId, ...body.duplicateTicketIds],
        },
      },
      include: {
        whatsappInstance: true,
        hiddenForUsers: groupTicketHiddenUsersInclude(actorUserId ?? ''),
      },
    });

    if (tickets.length !== body.duplicateTicketIds.length + 1) {
      return reply.badRequest('Um ou mais tickets informados nao foram encontrados.');
    }

    if (externalContext && tickets.some((ticket) => !apiTokenCanAccessTicket(externalContext, ticket))) {
      return reply.forbidden('Este token nao possui acesso a todos os tickets informados.');
    }

    const primaryTicket = tickets.find((ticket) => ticket.id === body.primaryTicketId);
    if (!primaryTicket) {
      return reply.badRequest('Ticket principal nao encontrado.');
    }

    const duplicateTickets = tickets.filter((ticket) => body.duplicateTicketIds.includes(ticket.id));

    if (internalAccess && !canViewTicket(
      internalAccess.session.userId,
      internalAccess.user.role,
      internalAccess.permissions,
      internalAccess.queueIds,
      primaryTicket,
      true,
    )) {
      return reply.forbidden('Voce nao possui permissao para mesclar o ticket principal.');
    }

    for (const ticket of duplicateTickets) {
      if (internalAccess && !canViewTicket(
        internalAccess.session.userId,
        internalAccess.user.role,
        internalAccess.permissions,
        internalAccess.queueIds,
        ticket,
        true,
      )) {
        return reply.forbidden('Voce nao possui permissao para mesclar um ou mais tickets duplicados.');
      }
    }

    if (primaryTicket.isGroup || duplicateTickets.some((ticket) => ticket.isGroup)) {
      return reply.badRequest('A combinacao esta disponivel somente para conversas individuais.');
    }

    if (
      primaryTicket.status !== 'open'
      && primaryTicket.status !== 'pending'
      && primaryTicket.status !== 'closed'
    ) {
      return reply.badRequest('O ticket principal precisa estar aberto, aguardando atendimento ou arquivado.');
    }

    const closedDuplicate = duplicateTickets.find((ticket) => ticket.status !== 'closed');
    if (closedDuplicate) {
      return reply.badRequest('Somente tickets arquivados podem ser incorporados ao ticket principal.');
    }

    const primaryIdentityKey = buildDuplicateDetectionKey(primaryTicket);
    const inconsistentDuplicate = duplicateTickets.find((ticket) => (
      buildDuplicateDetectionKey(ticket) !== primaryIdentityKey
    ));

    if (inconsistentDuplicate) {
      return reply.badRequest('Todos os tickets devem pertencer ao mesmo contato e a mesma instancia.');
    }

    const chatIdentity = buildTicketChatIdentity({
      remoteJid: primaryTicket.externalChatId,
      phone: primaryTicket.externalContactId,
      isGroup: false,
    });

    let merged;
    try {
      merged = await withTicketIdentityLock(app.prisma, {
        whatsappInstanceId: primaryTicket.whatsappInstanceId,
        canonicalChatId: chatIdentity.canonicalChatId ?? primaryTicket.externalChatId,
      }, async (tx) => {
        const currentPrimary = await tx.ticket.findUnique({
          where: { id: primaryTicket.id },
        });

        if (!currentPrimary) {
          throw new TicketMergeConflictError('O ticket principal nao esta mais disponivel.');
        }

        const currentDuplicates = await tx.ticket.findMany({
          where: {
            id: {
              in: duplicateTickets.map((ticket) => ticket.id),
            },
          },
        });

        const primaryStatusChanged = primaryTicket.status === 'closed'
          ? currentPrimary.status !== 'closed'
          : currentPrimary.status !== 'open' && currentPrimary.status !== 'pending';
        if (primaryStatusChanged) {
          throw new TicketMergeConflictError('O ticket principal mudou de estado. Atualize a tela e tente novamente.');
        }

        if (
          currentDuplicates.length !== duplicateTickets.length
          || currentDuplicates.some((ticket) => ticket.status !== 'closed')
          || currentDuplicates.some((ticket) => buildDuplicateDetectionKey(ticket) !== primaryIdentityKey)
        ) {
          throw new TicketMergeConflictError('Um dos tickets mudou de estado. Atualize a tela e tente novamente.');
        }

        const duplicateIds = currentDuplicates.map((ticket) => ticket.id);
        const duplicateMessageCount = await tx.ticketMessage.count({
          where: {
            ticketId: { in: duplicateIds },
          },
        });
        const movedMessages = await tx.ticketMessage.updateMany({
          where: {
            ticketId: { in: duplicateIds },
          },
          data: {
            ticketId: currentPrimary.id,
          },
        });
        const mergedServiceMinutes = currentDuplicates.reduce(
          (total, ticket) => total + calculateClosedTicketServiceMinutes(ticket),
          0,
        );

        await tx.ticketEvent.updateMany({
          where: {
            ticketId: { in: duplicateIds },
          },
          data: {
            ticketId: currentPrimary.id,
          },
        });

        await tx.ticketAssignment.updateMany({
          where: {
            ticketId: { in: duplicateIds },
          },
          data: {
            ticketId: currentPrimary.id,
          },
        });

        await tx.scheduledMessage.updateMany({
          where: {
            ticketId: { in: duplicateIds },
          },
          data: {
            ticketId: currentPrimary.id,
          },
        });

        const primaryAliases = await tx.ticketChatAlias.findMany({
          where: { ticketId: currentPrimary.id },
          select: {
            id: true,
            whatsappInstanceId: true,
            alias: true,
          },
        });
        const duplicateAliases = await tx.ticketChatAlias.findMany({
          where: { ticketId: { in: duplicateIds } },
          select: {
            id: true,
            whatsappInstanceId: true,
            alias: true,
          },
        });
        const knownAliasKeys = new Set(primaryAliases.map((alias) => `${alias.whatsappInstanceId}:${alias.alias}`));

        for (const alias of duplicateAliases) {
          const aliasKey = `${alias.whatsappInstanceId}:${alias.alias}`;
          if (knownAliasKeys.has(aliasKey)) {
            await tx.ticketChatAlias.delete({ where: { id: alias.id } });
            continue;
          }

          await tx.ticketChatAlias.update({
            where: { id: alias.id },
            data: {
              ticketId: currentPrimary.id,
              lastSeenAt: new Date(),
            },
          });
          knownAliasKeys.add(aliasKey);
        }

        const primaryDedupes = await tx.automationExecutionDedupe.findMany({
          where: { ticketId: currentPrimary.id },
          select: {
            id: true,
            automationId: true,
            dedupeKey: true,
          },
        });
        const duplicateDedupes = await tx.automationExecutionDedupe.findMany({
          where: { ticketId: { in: duplicateIds } },
          select: {
            id: true,
            automationId: true,
            dedupeKey: true,
          },
        });
        const knownDedupeKeys = new Set(primaryDedupes.map((dedupe) => `${dedupe.automationId}:${dedupe.dedupeKey}`));
        let discardedAutomationDedupeCount = 0;

        for (const dedupe of duplicateDedupes) {
          const dedupeKey = `${dedupe.automationId}:${dedupe.dedupeKey}`;
          if (knownDedupeKeys.has(dedupeKey)) {
            await tx.automationExecutionDedupe.delete({ where: { id: dedupe.id } });
            discardedAutomationDedupeCount += 1;
            continue;
          }

          await tx.automationExecutionDedupe.update({
            where: { id: dedupe.id },
            data: { ticketId: currentPrimary.id },
          });
          knownDedupeKeys.add(dedupeKey);
        }

        const mergeTimestamp = new Date();
        const latestPreviewOwner = [currentPrimary, ...currentDuplicates]
          .sort((a, b) => {
            const messageTimeDifference = new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
            return messageTimeDifference || new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
          })[0];

        const updatedPrimary = await tx.ticket.update({
          where: { id: currentPrimary.id },
          data: {
            customerId: currentPrimary.customerId ?? currentDuplicates.find((ticket) => ticket.customerId)?.customerId ?? null,
            externalContactId: currentPrimary.externalContactId ?? currentDuplicates.find((ticket) => ticket.externalContactId)?.externalContactId ?? null,
            customerNameSnapshot: currentPrimary.customerNameSnapshot || currentDuplicates.find((ticket) => ticket.customerNameSnapshot)?.customerNameSnapshot || currentPrimary.externalChatId,
            customerAvatarUrl: currentPrimary.customerAvatarUrl ?? currentDuplicates.find((ticket) => ticket.customerAvatarUrl)?.customerAvatarUrl ?? null,
            currentAgentId: currentPrimary.currentAgentId ?? currentDuplicates.find((ticket) => ticket.currentAgentId)?.currentAgentId ?? null,
            currentQueueId: currentPrimary.currentQueueId ?? currentDuplicates.find((ticket) => ticket.currentQueueId)?.currentQueueId ?? null,
            status: currentPrimary.status,
            unreadCount: currentPrimary.unreadCount + currentDuplicates.reduce((sum, ticket) => sum + ticket.unreadCount, 0),
            lastMessagePreview: latestPreviewOwner.lastMessagePreview ?? currentPrimary.lastMessagePreview,
            lastMessageAt: latestPreviewOwner.lastMessageAt,
            closedReason: currentPrimary.status === 'closed' ? currentPrimary.closedReason : null,
            closedAt: currentPrimary.status === 'closed' ? currentPrimary.closedAt : null,
            updatedAt: mergeTimestamp,
          },
        });

        await tx.ticketEvent.create({
          data: {
            id: randomUUID(),
            ticketId: updatedPrimary.id,
            eventType: 'assigned',
            actorUserId,
            metadata: {
              action: 'merged_tickets',
              primaryTicketId: updatedPrimary.id,
              mergedTicketIds: duplicateIds,
              preservedMessageCount: movedMessages.count,
              discardedAutomationDedupeCount,
              mergedServiceMinutes,
              serviceTimePolicy: 'sum_closed_segments_without_gap',
              ...(externalContext
                ? {
                    source: 'external_api',
                    tokenId: externalContext.tokenId,
                    tokenName: externalContext.tokenName,
                  }
                : {}),
            },
          },
        });

        await tx.ticket.deleteMany({
          where: {
            id: { in: duplicateIds },
          },
        });

        return {
          primaryTicketId: updatedPrimary.id,
          mergedTicketIds: duplicateIds,
          movedMessageCount: movedMessages.count,
          preservedMessageCount: duplicateMessageCount,
          discardedAutomationDedupeCount,
        };
      });
    } catch (error) {
      if (error instanceof TicketMergeConflictError) {
        return reply.conflict(error.message);
      }

      throw error;
    }

    app.io.emit('ticket.updated', {
      ticketId: merged.primaryTicketId,
    });

    app.io.emit('ticket.updated', {
      bulkDeletedTicketIds: merged.mergedTicketIds,
    });

    return reply.code(201).send(merged);
  };

  app.post('/tickets/merge', mergeTicketsHandler);
  // Keep the previous internal path working while clients migrate to the
  // explicit combine-tickets endpoint.
  app.post('/tickets/merge-duplicates', mergeTicketsHandler);
  app.post('/external/tickets/merge', async (request, reply) => {
    const accessToken = await requireApiAccessToken(app, request, reply, 'merge');
    if (!accessToken) return;

    return mergeTicketsHandler(request, reply, {
      tokenId: accessToken.id,
      tokenName: accessToken.name,
      createdByUserId: accessToken.createdByUserId,
      allowedQueueIds: accessToken.allowedQueueIds,
      allowedAgentIds: accessToken.allowedAgentIds,
      allowedInstanceIds: accessToken.allowedInstanceIds,
    });
  });
};
