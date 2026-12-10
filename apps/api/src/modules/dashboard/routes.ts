import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import { Prisma, type TicketStatus } from '@prisma/client';
import { requirePermission } from '../../lib/auth-guard.js';
import type { PermissionMap } from '../../lib/permissions.js';
import { groupTicketVisibilityWhere } from '../../lib/group-ticket-visibility.js';

const dashboardQuerySchema = z.object({
  range: z.enum(['today', '7d', '30d']).optional().default('7d'),
  agentId: z.string().uuid().optional(),
});

const DASHBOARD_TIME_ZONE = 'America/Sao_Paulo';
const DASHBOARD_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: DASHBOARD_TIME_ZONE,
  calendar: 'gregory',
  numberingSystem: 'latn',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

type CalendarDateParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function getCalendarDateParts(date: Date): CalendarDateParts {
  const parts = DASHBOARD_DATE_PARTS_FORMATTER.formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function getDashboardTimeZoneOffsetMs(date: Date) {
  const parts = getCalendarDateParts(date);
  const localTimeAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return localTimeAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function startOfCalendarDateInDashboardTimeZone(parts: CalendarDateParts) {
  const targetUtc = Date.UTC(parts.year, parts.month - 1, parts.day);
  let timestamp = targetUtc;

  // Resolve local midnight using the configured IANA time zone rather than
  // the container's default time zone.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const nextTimestamp = targetUtc - getDashboardTimeZoneOffsetMs(new Date(timestamp));
    if (nextTimestamp === timestamp) return new Date(timestamp);
    timestamp = nextTimestamp;
  }

  return new Date(timestamp);
}

function shiftCalendarDate(parts: CalendarDateParts, days: number): CalendarDateParts {
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: 0,
    minute: 0,
    second: 0,
  };
}

function calendarDateKey(parts: CalendarDateParts) {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function compareCalendarDates(left: CalendarDateParts, right: CalendarDateParts) {
  return Date.UTC(left.year, left.month - 1, left.day) - Date.UTC(right.year, right.month - 1, right.day);
}

function buildRange(range: 'today' | '7d' | '30d') {
  const now = new Date();
  const end = now;
  const today = getCalendarDateParts(now);

  if (range === 'today') {
    return { key: range, label: 'Hoje', from: startOfCalendarDateInDashboardTimeZone(today), to: end };
  }

  const days = range === '7d' ? 7 : 30;
  const from = startOfCalendarDateInDashboardTimeZone(shiftCalendarDate(today, -(days - 1)));
  return {
    key: range,
    label: range === '7d' ? 'Últimos 7 dias' : 'Últimos 30 dias',
    from,
    to: end,
  };
}

function average(values: number[]) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function minutesBetween(from: Date, to: Date) {
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
}

function resolveMergedServiceMinutes(value: Prisma.JsonValue | null | undefined) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 0;
  }

  const rawMinutes = (value as Record<string, unknown>).mergedServiceMinutes;
  if (typeof rawMinutes !== 'number' || !Number.isFinite(rawMinutes) || rawMinutes < 0) {
    return 0;
  }

  return Math.round(rawMinutes);
}

function uniqueTicketsById<T extends { id: string }>(tickets: T[]) {
  return Array.from(new Map(tickets.map((ticket) => [ticket.id, ticket])).values());
}

function isOpaqueTicketIdentifier(value: string | null | undefined) {
  if (typeof value !== 'string') {
    return false;
  }

  const normalized = value.trim();
  if (!normalized) {
    return false;
  }

  if (normalized.includes('@')) {
    return true;
  }

  return /^[0-9-]{10,}$/.test(normalized);
}

function resolveDashboardTicketName(ticket: {
  isGroup: boolean;
  title: string | null;
  customerNameSnapshot: string;
  customer?: { name: string } | null;
}) {
  const groupTitle = typeof ticket.title === 'string' ? ticket.title.trim() : '';
  if (ticket.isGroup && groupTitle.length > 0) {
    return groupTitle;
  }

  const customerName = ticket.customer?.name?.trim();
  if (customerName) {
    return customerName;
  }

  const snapshot = ticket.customerNameSnapshot?.trim();
  if (snapshot && !isOpaqueTicketIdentifier(snapshot)) {
    return snapshot;
  }

  return ticket.isGroup ? 'Grupo sem nome' : 'Contato sem nome';
}

function buildVisibilityFilters(
  permissions: PermissionMap,
  queueIds: string[],
  userId: string,
) {
  return [
    ...(permissions['tickets.groups']
      ? [{
          isGroup: true,
        }]
      : []),
    { currentAgentId: userId, isGroup: false },
    ...(queueIds.length > 0
      ? [{
          isGroup: false,
          ...(permissions['tickets.viewOthers']
            ? {}
            : { currentAgentId: null }),
          currentQueueId: { in: queueIds },
        }]
      : []),
    ...(permissions['tickets.viewUnassigned']
      ? [{
          isGroup: false,
          ...(permissions['tickets.viewOthers']
            ? {}
            : { currentAgentId: null }),
          currentQueueId: null,
        }]
      : []),
  ];
}

function buildVisibleTicketWhere(
  permissions: PermissionMap,
  queueIds: string[],
  userId: string,
  userRole: 'admin' | 'agent',
) {
  const hiddenGroupConstraint = groupTicketVisibilityWhere({ id: userId, role: userRole });

  if (permissions['tickets.viewAll']) {
    return hiddenGroupConstraint;
  }

  return {
    AND: [
      { OR: buildVisibilityFilters(permissions, queueIds, userId) },
      hiddenGroupConstraint,
    ],
  };
}

const dashboardScopedTicketConstraint: Prisma.TicketWhereInput = {
  OR: [
    { customerId: null },
    {
      customer: {
        is: {
          dashboardExcludedAt: null,
        },
      },
    },
  ],
};

const dashboardTicketSelect = {
  id: true,
  status: true,
  isGroup: true,
  customerNameSnapshot: true,
  title: true,
  customer: { select: { name: true } },
  unreadCount: true,
  createdAt: true,
  closedAt: true,
  updatedAt: true,
  currentAgent: { select: { id: true, name: true } },
  currentQueue: { select: { id: true, name: true, color: true } },
} satisfies Prisma.TicketSelect;

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.get('/dashboard/overview', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'dashboard.view');
    if (!access) return;

    const query = dashboardQuerySchema.parse(request.query);
    const range = buildRange(query.range);
    const visibleTicketWhere = buildVisibleTicketWhere(access.permissions, access.queueIds, access.session.userId, access.user.role);
    const selectedAgentId = query.agentId ?? null;

    if (selectedAgentId && selectedAgentId !== access.session.userId && !access.permissions['team.view']) {
      return reply.forbidden('Voce nao possui permissao para visualizar o dashboard de outros usuarios.');
    }

    const selectedAgentConstraint = selectedAgentId ? { currentAgentId: selectedAgentId } : {};

    const activeTickets = await app.prisma.ticket.findMany({
      where: {
        AND: [
          visibleTicketWhere,
          dashboardScopedTicketConstraint,
          selectedAgentConstraint,
          { status: { in: ['open', 'pending'] as TicketStatus[] } },
        ],
      },
      select: dashboardTicketSelect,
      orderBy: { updatedAt: 'desc' },
    });

    const periodTickets = await app.prisma.ticket.findMany({
      where: {
        AND: [
          visibleTicketWhere,
          dashboardScopedTicketConstraint,
          selectedAgentConstraint,
          {
            OR: [
              { createdAt: { gte: range.from, lte: range.to } },
              { closedAt: { gte: range.from, lte: range.to } },
            ],
          },
        ],
      },
      select: dashboardTicketSelect,
    });

    const periodNonGroupTicketIds = periodTickets
      .filter((ticket) => !ticket.isGroup)
      .map((ticket) => ticket.id);
    const mergedServiceEvents = periodNonGroupTicketIds.length > 0
      ? await app.prisma.ticketEvent.findMany({
          where: {
            ticketId: { in: periodNonGroupTicketIds },
            eventType: 'assigned',
            metadata: {
              path: ['action'],
              equals: 'merged_tickets',
            },
          },
          select: {
            ticketId: true,
            metadata: true,
          },
        })
      : [];
    const mergedServiceMinutesByTicket = new Map<string, number>();
    for (const event of mergedServiceEvents) {
      const currentMinutes = mergedServiceMinutesByTicket.get(event.ticketId) ?? 0;
      mergedServiceMinutesByTicket.set(
        event.ticketId,
        currentMinutes + resolveMergedServiceMinutes(event.metadata),
      );
    }

    const createdTicketIds = periodTickets
      .filter((ticket) => !ticket.isGroup && ticket.createdAt >= range.from && ticket.createdAt <= range.to)
      .map((ticket) => ticket.id);

    const periodMessages = await app.prisma.ticketMessage.findMany({
      where: {
        createdAt: { gte: range.from, lte: range.to },
        ticket: {
          AND: [
            visibleTicketWhere,
            dashboardScopedTicketConstraint,
            selectedAgentConstraint,
          ],
        },
      },
      select: {
        id: true,
        ticketId: true,
        direction: true,
        senderAgentId: true,
        createdAt: true,
        ticket: {
          select: {
            isGroup: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const periodNonGroupMessages = periodMessages.filter((message) => !message.ticket.isGroup);

    const createdTicketMessages = createdTicketIds.length > 0
      ? await app.prisma.ticketMessage.findMany({
          where: {
            ticketId: { in: createdTicketIds },
          },
          select: {
            ticketId: true,
            direction: true,
            senderAgentId: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        })
      : [];

    const firstResponseMinutes: number[] = [];
    const acceptanceMinutes: number[] = [];
    const handleMinutes: number[] = [];

    const createdTicketMap = new Map(periodTickets.filter((ticket) => !ticket.isGroup).map((ticket) => [ticket.id, ticket]));
    const acceptedEvents = createdTicketIds.length > 0
      ? await app.prisma.ticketEvent.findMany({
          where: {
            ticketId: { in: createdTicketIds },
            eventType: 'accepted',
          },
          select: {
            ticketId: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const firstAcceptanceByTicket = new Map<string, Date>();
    for (const event of acceptedEvents) {
      const ticket = createdTicketMap.get(event.ticketId);
      if (ticket && event.createdAt >= ticket.createdAt && !firstAcceptanceByTicket.has(event.ticketId)) {
        firstAcceptanceByTicket.set(event.ticketId, event.createdAt);
      }
    }
    const messagesByTicket = new Map<string, typeof createdTicketMessages>();

    for (const message of createdTicketMessages) {
      const current = messagesByTicket.get(message.ticketId) ?? [];
      current.push(message);
      messagesByTicket.set(message.ticketId, current);
    }

    for (const ticketId of createdTicketIds) {
      const ticket = createdTicketMap.get(ticketId);
      if (!ticket) continue;

      const ticketMessages = messagesByTicket.get(ticketId) ?? [];
      const firstOutbound = ticketMessages.find((message) => message.direction === 'outbound' && message.createdAt >= ticket.createdAt);
      const firstAcceptanceAt = firstAcceptanceByTicket.get(ticketId);

      if (firstOutbound) {
        const responseMinutes = minutesBetween(ticket.createdAt, firstOutbound.createdAt);
        firstResponseMinutes.push(responseMinutes);
      }

      if (firstAcceptanceAt) {
        acceptanceMinutes.push(minutesBetween(ticket.createdAt, firstAcceptanceAt));
      }
    }

    for (const ticket of periodTickets) {
      if (!ticket.isGroup && ticket.closedAt) {
        handleMinutes.push(
          minutesBetween(ticket.createdAt, ticket.closedAt)
          + (mergedServiceMinutesByTicket.get(ticket.id) ?? 0),
        );
      }
    }

    const daySeriesMap = new Map<string, { date: string; created: number; closed: number; inbound: number; outbound: number }>();
    const lastCalendarDate = getCalendarDateParts(range.to);
    let cursorCalendarDate = getCalendarDateParts(range.from);
    while (compareCalendarDates(cursorCalendarDate, lastCalendarDate) <= 0) {
      const key = calendarDateKey(cursorCalendarDate);
      daySeriesMap.set(key, { date: key, created: 0, closed: 0, inbound: 0, outbound: 0 });
      cursorCalendarDate = shiftCalendarDate(cursorCalendarDate, 1);
    }

    for (const ticket of periodTickets) {
      if (ticket.isGroup) {
        continue;
      }

      const createdKey = calendarDateKey(getCalendarDateParts(ticket.createdAt));
      if (daySeriesMap.has(createdKey)) {
        daySeriesMap.get(createdKey)!.created += 1;
      }

      if (ticket.closedAt) {
        const closedKey = calendarDateKey(getCalendarDateParts(ticket.closedAt));
        if (daySeriesMap.has(closedKey)) {
          daySeriesMap.get(closedKey)!.closed += 1;
        }
      }
    }

    for (const message of periodNonGroupMessages) {
      const key = calendarDateKey(getCalendarDateParts(message.createdAt));
      if (!daySeriesMap.has(key)) continue;
      if (message.direction === 'inbound') {
        daySeriesMap.get(key)!.inbound += 1;
      }
      if (message.direction === 'outbound') {
        daySeriesMap.get(key)!.outbound += 1;
      }
    }

    const nonGroupDashboardTickets = uniqueTicketsById([...activeTickets, ...periodTickets].filter((ticket) => !ticket.isGroup));

    const queueStats = new Map<string, { id: string; name: string; color: string | null; open: number; pending: number; closed: number }>();
    for (const ticket of nonGroupDashboardTickets) {
      const queueId = ticket.currentQueue?.id ?? 'without-queue';
      const current = queueStats.get(queueId) ?? {
        id: queueId,
        name: ticket.currentQueue?.name ?? 'Sem fila',
        color: ticket.currentQueue?.color ?? null,
        open: 0,
        pending: 0,
        closed: 0,
      };

      if (ticket.status === 'open') current.open += 1;
      if (ticket.status === 'pending') current.pending += 1;
      if (ticket.closedAt && ticket.closedAt >= range.from && ticket.closedAt <= range.to) current.closed += 1;
      queueStats.set(queueId, current);
    }

    const agentStats = new Map<string, { id: string; name: string; open: number; pending: number; closed: number }>();
    for (const ticket of nonGroupDashboardTickets) {
      const agentId = ticket.currentAgent?.id ?? 'without-agent';
      const current = agentStats.get(agentId) ?? {
        id: agentId,
        name: ticket.currentAgent?.name ?? 'Sem agente',
        open: 0,
        pending: 0,
        closed: 0,
      };

      if (ticket.status === 'open') current.open += 1;
      if (ticket.status === 'pending') current.pending += 1;
      if (ticket.closedAt && ticket.closedAt >= range.from && ticket.closedAt <= range.to) current.closed += 1;
      agentStats.set(agentId, current);
    }

    const pendingActiveTickets = activeTickets.filter((ticket) => ticket.status === 'pending' && !ticket.isGroup);
    const pendingInboundMessages = pendingActiveTickets.length > 0
      ? await app.prisma.ticketMessage.findMany({
          where: {
            ticketId: { in: pendingActiveTickets.map((ticket) => ticket.id) },
            direction: 'inbound',
          },
          select: {
            ticketId: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        })
      : [];

    const lastInboundByTicket = new Map<string, Date>();
    for (const message of pendingInboundMessages) {
      if (!lastInboundByTicket.has(message.ticketId)) {
        lastInboundByTicket.set(message.ticketId, message.createdAt);
      }
    }

    const stalePending = pendingActiveTickets
      .map((ticket) => ({
        id: ticket.id,
        customerName: resolveDashboardTicketName(ticket),
        waitingMinutes: minutesBetween(lastInboundByTicket.get(ticket.id) ?? ticket.createdAt, new Date()),
        queueName: ticket.currentQueue?.name ?? 'Sem fila',
        agentName: ticket.currentAgent?.name ?? 'Sem agente',
      }))
      .sort((a, b) => b.waitingMinutes - a.waitingMinutes)
      .slice(0, 8);

    return {
      period: {
        key: range.key,
        label: range.label,
        from: range.from,
        to: range.to,
      },
      selectedAgentId,
      overview: {
        openTickets: activeTickets.filter((ticket) => ticket.status === 'open' && !ticket.isGroup).length,
        pendingTickets: activeTickets.filter((ticket) => ticket.status === 'pending' && !ticket.isGroup).length,
        groupTickets: activeTickets.filter((ticket) => ticket.isGroup).length,
        closedInPeriod: periodTickets.filter((ticket) => !ticket.isGroup && ticket.closedAt && ticket.closedAt >= range.from && ticket.closedAt <= range.to).length,
        unassignedTickets: activeTickets.filter((ticket) => !ticket.currentAgent && !ticket.isGroup).length,
        withoutQueueTickets: activeTickets.filter((ticket) => !ticket.currentQueue && !ticket.isGroup).length,
        inboundMessages: periodMessages.filter((message) => message.direction === 'inbound').length,
        outboundMessages: periodMessages.filter((message) => message.direction === 'outbound').length,
        averageFirstResponseMinutes: average(firstResponseMinutes),
        averageHandleMinutes: average(handleMinutes),
        averageAcceptanceMinutes: average(acceptanceMinutes),
      },
      queues: Array.from(queueStats.values()).sort((a, b) => (b.open + b.pending + b.closed) - (a.open + a.pending + a.closed)),
      agents: Array.from(agentStats.values()).sort((a, b) => (b.open + b.pending + b.closed) - (a.open + a.pending + a.closed)),
      dailySeries: Array.from(daySeriesMap.values()),
      alerts: {
        stalePending,
        withoutQueue: activeTickets.filter((ticket) => !ticket.currentQueue && !ticket.isGroup).slice(0, 8).map((ticket) => ({
          id: ticket.id,
          customerName: resolveDashboardTicketName(ticket),
          status: ticket.status,
        })),
        withoutAgent: activeTickets.filter((ticket) => !ticket.currentAgent && !ticket.isGroup).slice(0, 8).map((ticket) => ({
          id: ticket.id,
          customerName: resolveDashboardTicketName(ticket),
          status: ticket.status,
        })),
      },
    };
  });
};
