import { randomUUID } from 'node:crypto';
import type { Prisma, Ticket } from '@prisma/client';

function calculateClosedTicketServiceMinutes(ticket: Pick<Ticket, 'createdAt' | 'closedAt'>) {
  if (!ticket.closedAt) {
    return 0;
  }

  return Math.max(0, Math.round((ticket.closedAt.getTime() - ticket.createdAt.getTime()) / 60_000));
}

export async function mergeClosedTicketRecords(
  tx: Prisma.TransactionClient,
  primaryTicket: Ticket,
  duplicateTickets: Ticket[],
  params: {
    actorUserId: string | null;
    auditMetadata?: Prisma.InputJsonObject;
  },
) {
  const duplicateIds = duplicateTickets.map((ticket) => ticket.id);
  if (duplicateIds.length === 0) {
    return {
      primaryTicket,
      primaryTicketId: primaryTicket.id,
      mergedTicketIds: [],
      movedMessageCount: 0,
      preservedMessageCount: 0,
      discardedAutomationDedupeCount: 0,
    };
  }

  const duplicateMessageCount = await tx.ticketMessage.count({
    where: { ticketId: { in: duplicateIds } },
  });
  const movedMessages = await tx.ticketMessage.updateMany({
    where: { ticketId: { in: duplicateIds } },
    data: { ticketId: primaryTicket.id },
  });
  const mergedServiceMinutes = duplicateTickets.reduce(
    (total, ticket) => total + calculateClosedTicketServiceMinutes(ticket),
    0,
  );

  await tx.ticketEvent.updateMany({
    where: { ticketId: { in: duplicateIds } },
    data: { ticketId: primaryTicket.id },
  });
  await tx.ticketAssignment.updateMany({
    where: { ticketId: { in: duplicateIds } },
    data: { ticketId: primaryTicket.id },
  });
  await tx.scheduledMessage.updateMany({
    where: { ticketId: { in: duplicateIds } },
    data: { ticketId: primaryTicket.id },
  });
  await tx.whatsAppClickAttribution.updateMany({
    where: { ticketId: { in: duplicateIds } },
    data: { ticketId: primaryTicket.id },
  });

  const primaryAliases = await tx.ticketChatAlias.findMany({
    where: { ticketId: primaryTicket.id },
    select: { id: true, whatsappInstanceId: true, alias: true },
  });
  const duplicateAliases = await tx.ticketChatAlias.findMany({
    where: { ticketId: { in: duplicateIds } },
    select: { id: true, whatsappInstanceId: true, alias: true },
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
      data: { ticketId: primaryTicket.id, lastSeenAt: new Date() },
    });
    knownAliasKeys.add(aliasKey);
  }

  const primaryDedupes = await tx.automationExecutionDedupe.findMany({
    where: { ticketId: primaryTicket.id },
    select: { id: true, automationId: true, dedupeKey: true },
  });
  const duplicateDedupes = await tx.automationExecutionDedupe.findMany({
    where: { ticketId: { in: duplicateIds } },
    select: { id: true, automationId: true, dedupeKey: true },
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
      data: { ticketId: primaryTicket.id },
    });
    knownDedupeKeys.add(dedupeKey);
  }

  const latestPreviewOwner = [primaryTicket, ...duplicateTickets].sort((left, right) => {
    const messageTimeDifference = right.lastMessageAt.getTime() - left.lastMessageAt.getTime();
    return messageTimeDifference || right.updatedAt.getTime() - left.updatedAt.getTime();
  })[0] ?? primaryTicket;
  const mergeTimestamp = new Date();
  const updatedPrimary = await tx.ticket.update({
    where: { id: primaryTicket.id },
    data: {
      customerId: primaryTicket.customerId ?? duplicateTickets.find((ticket) => ticket.customerId)?.customerId ?? null,
      externalContactId: primaryTicket.externalContactId ?? duplicateTickets.find((ticket) => ticket.externalContactId)?.externalContactId ?? null,
      customerNameSnapshot: primaryTicket.customerNameSnapshot
        || duplicateTickets.find((ticket) => ticket.customerNameSnapshot)?.customerNameSnapshot
        || primaryTicket.externalChatId,
      customerAvatarUrl: primaryTicket.customerAvatarUrl ?? duplicateTickets.find((ticket) => ticket.customerAvatarUrl)?.customerAvatarUrl ?? null,
      currentAgentId: primaryTicket.currentAgentId ?? duplicateTickets.find((ticket) => ticket.currentAgentId)?.currentAgentId ?? null,
      currentQueueId: primaryTicket.currentQueueId ?? duplicateTickets.find((ticket) => ticket.currentQueueId)?.currentQueueId ?? null,
      status: primaryTicket.status,
      unreadCount: primaryTicket.unreadCount + duplicateTickets.reduce((sum, ticket) => sum + ticket.unreadCount, 0),
      lastMessagePreview: latestPreviewOwner.lastMessagePreview ?? primaryTicket.lastMessagePreview,
      lastMessageAt: latestPreviewOwner.lastMessageAt,
      closedReason: primaryTicket.status === 'closed' ? primaryTicket.closedReason : null,
      closedAt: primaryTicket.status === 'closed' ? primaryTicket.closedAt : null,
      updatedAt: mergeTimestamp,
    },
  });

  await tx.ticketEvent.create({
    data: {
      id: randomUUID(),
      ticketId: updatedPrimary.id,
      eventType: 'assigned',
      actorUserId: params.actorUserId,
      metadata: {
        action: 'merged_tickets',
        primaryTicketId: updatedPrimary.id,
        mergedTicketIds: duplicateIds,
        preservedMessageCount: movedMessages.count,
        discardedAutomationDedupeCount,
        mergedServiceMinutes,
        serviceTimePolicy: 'sum_closed_segments_without_gap',
        ...(params.auditMetadata ?? {}),
      },
    },
  });

  await tx.ticket.deleteMany({ where: { id: { in: duplicateIds } } });

  return {
    primaryTicket: updatedPrimary,
    primaryTicketId: updatedPrimary.id,
    mergedTicketIds: duplicateIds,
    movedMessageCount: movedMessages.count,
    preservedMessageCount: duplicateMessageCount,
    discardedAutomationDedupeCount,
  };
}
