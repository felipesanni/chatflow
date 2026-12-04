import assert from 'node:assert/strict';
import test from 'node:test';
import type { FastifyInstance } from 'fastify';
import { attachWhatsAppAttributionToTicket, extractWhatsAppAttributionMarker } from '../src/lib/whatsapp-attribution.js';

const clickId = '3ef63bd6-c86b-4593-95d5-60954976dfd6';
const ticketId = '97978a31-836f-416c-9b19-14f96936dd6e';

function markerFor(id: string) {
  const encodedId = id
    .replaceAll('-', '')
    .split('')
    .map((nibble) => String.fromCharCode(0xfe00 + Number.parseInt(nibble, 16)))
    .join('');

  return '\u2063' + encodedId + '\u2063';
}

test('extracts the invisible marker without adding a line break to the message', () => {
  const visibleBody = 'Olá! Vim pela Home do site e gostaria de um orçamento';
  const result = extractWhatsAppAttributionMarker(visibleBody + markerFor(clickId));

  assert.deepEqual(result, { body: visibleBody, clickId });
  assert.equal(result.body.includes('\n'), false);
  assert.equal(result.body.includes('\r'), false);
});

test('extracts the marker when WhatsApp removes the trailing separator', () => {
  const visibleBody = 'Olá! Vim pela Home do site e gostaria de um orçamento';
  const whatsappBody = visibleBody + markerFor(clickId).slice(0, -1);
  const result = extractWhatsAppAttributionMarker(whatsappBody);

  assert.deepEqual(result, { body: visibleBody, clickId });
  assert.equal(result.body.includes('\n'), false);
  assert.equal(result.body.includes('\r'), false);
});

test('emits a ticket refresh signal after a click attribution is linked', async () => {
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const app = {
    prisma: {
      whatsAppClickAttribution: {
        findUnique: async () => ({ ticketId: null }),
        updateMany: async () => ({ count: 1 }),
      },
    },
    io: {
      emit: (event: string, payload: unknown) => {
        emitted.push({ event, payload });
      },
    },
  } as unknown as FastifyInstance;

  assert.equal(await attachWhatsAppAttributionToTicket(app, clickId, ticketId), true);
  assert.deepEqual(emitted, [{ event: 'ticket.attribution.updated', payload: { ticketId } }]);
});
