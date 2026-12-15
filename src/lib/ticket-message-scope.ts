export type TicketMessageScope = {
  ticketId: string | null;
  nextRequest: number;
  appliedRequest: number;
  loadingRequest: number;
  scheduledRequest: number;
  appliedScheduledRequest: number;
};

export function createTicketMessageScope(ticketId: string | null): TicketMessageScope {
  return {
    ticketId,
    nextRequest: 0,
    appliedRequest: 0,
    loadingRequest: 0,
    scheduledRequest: 0,
    appliedScheduledRequest: 0,
  };
}

export function acceptTicketMessageResponse(
  current: TicketMessageScope,
  requested: TicketMessageScope,
  requestId: number,
  kind: "messages" | "scheduled",
) {
  if (current !== requested) return false;
  const appliedKey = kind === "messages" ? "appliedRequest" : "appliedScheduledRequest";
  if (requestId < current[appliedKey]) return false;
  current[appliedKey] = requestId;
  return true;
}

export function filterTicketMessages<T extends { ticketId: string }>(items: T[], ticketId: string): T[] {
  return items.filter((item) => item.ticketId === ticketId);
}
