import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { hasValidWhatsAppAttributionSignature } from '../src/lib/whatsapp-attribution-signature.js';

const body = Buffer.from('{"event":"whatsapp_click"}', 'utf8');
const timestamp = '1796300000';
const oldSecret = 'old-secret-'.padEnd(48, 'a');
const newSecret = 'new-secret-'.padEnd(48, 'b');

function sign(secret: string) {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest('hex')}`;
}

test('accepts a signature from either rotation key', () => {
  assert.equal(hasValidWhatsAppAttributionSignature(sign(oldSecret), timestamp, body, [oldSecret, newSecret]), true);
  assert.equal(hasValidWhatsAppAttributionSignature(sign(newSecret), timestamp, body, [oldSecret, newSecret]), true);
});

test('rejects malformed signatures, changed bodies, and unaccepted keys', () => {
  assert.equal(hasValidWhatsAppAttributionSignature(undefined, timestamp, body, [oldSecret]), false);
  assert.equal(hasValidWhatsAppAttributionSignature('v1=not-hex', timestamp, body, [oldSecret]), false);
  assert.equal(hasValidWhatsAppAttributionSignature(sign(oldSecret), timestamp, Buffer.from('changed'), [newSecret]), false);
  assert.equal(hasValidWhatsAppAttributionSignature(sign(oldSecret), timestamp, body, []), false);
});
