import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRecentClosedTicketIdentityWhere,
  buildTicketChatIdentity,
  CLOSED_TICKET_AUTO_REOPEN_TIME_ZONE,
  CLOSED_TICKET_CONTINUATION_WINDOW_MS,
  getSameDayClosedTicketWindow,
  isRecentClosedTicketContinuation,
  selectUniqueTicketToAutoReopen,
} from '../src/lib/ticket-identity.js';

const instanceId = '20000000-0000-4000-8000-000000000001';
const phone = '5511999999999';

test('auto-reopens only one matching closed ticket from the same Sao Paulo day', () => {
  const messageAt = new Date('2026-12-10T02:30:00.000Z');
  const window = getSameDayClosedTicketWindow(messageAt);
  const oneCandidate = { id: 'closed-ticket' };

  assert.equal(CLOSED_TICKET_AUTO_REOPEN_TIME_ZONE, 'America/Sao_Paulo');
  assert.equal(window.closedAtFrom.toISOString(), '2026-12-09T03:00:00.000Z');
  assert.equal(window.closedAtTo, messageAt);
  assert.equal(new Date('2026-12-09T02:59:59.999Z') < window.closedAtFrom, true);
  assert.equal(selectUniqueTicketToAutoReopen([oneCandidate]), oneCandidate);
  assert.equal(selectUniqueTicketToAutoReopen([]), null);
  assert.equal(selectUniqueTicketToAutoReopen([oneCandidate, { id: 'another-closed-ticket' }]), null);
});

test('closed-ticket lookup is scoped to the same instance and direct-chat identity', () => {
  const identity = buildTicketChatIdentity({
    remoteJid: `${phone}@s.whatsapp.net`,
    phone,
    aliases: [`${phone}@c.us`],
  });
  const closedAtFrom = new Date('2026-12-08T12:00:00.000Z');
  const closedAtTo = new Date('2026-12-09T12:00:00.000Z');
  const where = buildRecentClosedTicketIdentityWhere(instanceId, identity, {
    closedAtFrom,
    closedAtTo,
    aliasTicketIds: ['legacy-ticket'],
  });

  assert.equal(where.whatsappInstanceId, instanceId);
  assert.equal(where.isGroup, false);
  assert.equal(where.status, 'closed');
  assert.deepEqual(where.closedAt, { gte: closedAtFrom, lte: closedAtTo });
  assert.deepEqual(where.OR, [
    { externalChatId: { in: identity.lookupChatIds } },
    { externalContactId: phone },
    { id: { in: ['legacy-ticket'] } },
  ]);
});

test('marks a closed ticket as a possible continuation only within the seven-day window', () => {
  const continuationStartAt = new Date('2026-12-09T12:00:00.000Z');

  assert.equal(
    isRecentClosedTicketContinuation(
      new Date(continuationStartAt.getTime() - CLOSED_TICKET_CONTINUATION_WINDOW_MS),
      continuationStartAt,
    ),
    true,
  );
  assert.equal(
    isRecentClosedTicketContinuation(new Date('2026-12-06T12:00:00.000Z'), continuationStartAt),
    true,
  );
  assert.equal(
    isRecentClosedTicketContinuation(
      new Date(continuationStartAt.getTime() - CLOSED_TICKET_CONTINUATION_WINDOW_MS - 1),
      continuationStartAt,
    ),
    false,
  );
  assert.equal(
    isRecentClosedTicketContinuation(new Date(continuationStartAt.getTime() + 1), continuationStartAt),
    false,
  );
  assert.equal(isRecentClosedTicketContinuation(null, continuationStartAt), false);
});
