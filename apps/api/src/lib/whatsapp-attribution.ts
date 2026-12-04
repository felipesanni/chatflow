import type { FastifyInstance } from 'fastify';

const MARKER_PATTERN = /\u2063([\uFE00-\uFE0F]{32})(?:\u2063|$)/gu;
const UUID_V4_HEX_PATTERN = /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/i;

export function extractWhatsAppAttributionMarker(body: string) {
  const matches = Array.from(body.matchAll(MARKER_PATTERN));
  if (matches.length !== 1) {
    return { body, clickId: null };
  }

  const match = matches[0];
  const encodedId = match[1];
  const hexId = Array.from(encodedId, (character) => {
    const nibble = character.codePointAt(0)! - 0xfe00;
    return nibble.toString(16);
  }).join('');

  if (!UUID_V4_HEX_PATTERN.test(hexId)) {
    return { body, clickId: null };
  }

  const clickId = [
    hexId.slice(0, 8),
    hexId.slice(8, 12),
    hexId.slice(12, 16),
    hexId.slice(16, 20),
    hexId.slice(20),
  ].join('-');

  const markerStart = match.index ?? -1;
  if (markerStart < 0) {
    return { body, clickId: null };
  }

  const markerEnd = markerStart + match[0].length;
  return {
    body: `${body.slice(0, markerStart)}${body.slice(markerEnd)}`,
    clickId,
  };
}

export async function attachWhatsAppAttributionToTicket(
  app: FastifyInstance,
  clickId: string,
  ticketId: string,
) {
  const existing = await app.prisma.whatsAppClickAttribution.findUnique({
    where: { clickId },
    select: { ticketId: true },
  });

  if (!existing || existing.ticketId) {
    return false;
  }

  const result = await app.prisma.whatsAppClickAttribution.updateMany({
    where: { clickId, ticketId: null },
    data: { ticketId, matchedAt: new Date() },
  });

  if (result.count !== 1) {
    return false;
  }

  app.io.emit('ticket.attribution.updated', { ticketId });
  return true;
}
