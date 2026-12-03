import { createHmac, timingSafeEqual } from 'node:crypto';

export function hasValidWhatsAppAttributionSignature(
  signatureHeader: string | undefined,
  timestamp: string,
  rawBody: Buffer,
  acceptedSecrets: readonly string[],
) {
  const match = typeof signatureHeader === 'string'
    ? /^v1=([0-9a-f]{64})$/iu.exec(signatureHeader)
    : null;
  if (!match || acceptedSecrets.length === 0) return false;

  const provided = Buffer.from(match[1], 'hex');
  let matched = 0;

  for (const secret of acceptedSecrets) {
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.`, 'utf8')
      .update(rawBody)
      .digest();
    const isMatch = provided.length === expected.length && timingSafeEqual(provided, expected);
    matched |= Number(isMatch);
  }

  return matched === 1;
}
