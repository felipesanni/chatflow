import { Transform } from 'node:stream';
import type { FastifyPluginAsync, FastifyRequest, preParsingHookHandler } from 'fastify';
import { z } from 'zod';
import { loadEnv } from '../../config/env.js';
import { attachWhatsAppAttributionToTicket } from '../../lib/whatsapp-attribution.js';
import { hasValidWhatsAppAttributionEd25519Signature } from '../../lib/whatsapp-attribution-jwks.js';
import { hasValidWhatsAppAttributionSignature } from '../../lib/whatsapp-attribution-signature.js';

const BODY_LIMIT_BYTES = 8_192;
const MAX_TIMESTAMP_AGE_SECONDS = 300;

const attributionValueSchema = z.string().max(100).refine((value) => {
  if (value === '') return true;

  return (
    value === value.trim().normalize('NFKC')
    && /^[\p{L}\p{N} _~.-]+$/u.test(value)
    && !/^\+?\d[\d\s().-]{7,}\d$/u.test(value)
  );
});

const attributionSourceContextSchema = z.object({
  source: attributionValueSchema,
  medium: attributionValueSchema,
  classification: z.string().max(80).regex(/^[a-z0-9_]+$/iu),
  referrer_host: z.string().max(253).refine((value) => (
    value === '' || /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/iu.test(value)
  )),
}).strict();

const attributionTouchSchema = z.object({
  utm_source: attributionValueSchema,
  utm_medium: attributionValueSchema,
  utm_campaign: attributionValueSchema,
  utm_content: attributionValueSchema,
  utm_term: attributionValueSchema,
  origem: attributionValueSchema,
  source_context: attributionSourceContextSchema.optional(),
}).strict();

const safePathSchema = z.string().max(512).refine((value) => (
  value.length > 0
  && value.startsWith('/')
  && !value.startsWith('//')
  && !/[?#\\\u0000-\u001f]/u.test(value)
));

const clickEventSchema = z.object({
  schema_version: z.literal(1),
  event: z.literal('whatsapp_click'),
  click_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu),
  occurred_at: z.string().datetime(),
  button_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,79}$/u),
  entry_page: safePathSchema,
  click_page: safePathSchema,
  attribution: z.object({
    first_touch: attributionTouchSchema,
    last_touch: attributionTouchSchema,
  }).strict(),
}).strict();

const env = loadEnv();
const rawBodies = new WeakMap<FastifyRequest, Buffer>();

type LengthAwareTransform = Transform & { receivedEncodedLength: number };

const captureRawBody: preParsingHookHandler = (request, _reply, payload, done) => {
  const chunks: Buffer[] = [];
  let byteLength = 0;

  const transform = new Transform({
    transform(chunk: Buffer | string, encoding, callback) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      byteLength += bytes.byteLength;
      (this as LengthAwareTransform).receivedEncodedLength = byteLength;

      if (byteLength <= BODY_LIMIT_BYTES) {
        chunks.push(bytes);
      }

      callback(null, bytes);
    },
    flush(callback) {
      if (byteLength <= BODY_LIMIT_BYTES) {
        rawBodies.set(request, Buffer.concat(chunks));
      }

      callback();
    },
  }) as LengthAwareTransform;

  transform.receivedEncodedLength = 0;
  payload.pipe(transform);
  done(null, transform);
};

function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'P2002';
}

function getSingleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export const whatsappAttributionRoutes: FastifyPluginAsync = async (app) => {
  app.post('/whatsapp/attribution/click', {
    bodyLimit: BODY_LIMIT_BYTES,
    preParsing: captureRawBody,
  }, async (request, reply) => {
    const acceptedSecrets = [
      env.SITE_ATTRIBUTION_HMAC_SECRET,
      env.SITE_ATTRIBUTION_HMAC_SECRET_SECONDARY,
    ].filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
    const jwksUrl = env.SITE_ATTRIBUTION_JWKS_URL;

    if (acceptedSecrets.length === 0 && !jwksUrl) {
      return reply.code(503).send({ message: 'Receptor de atribuição não configurado.' });
    }

    const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') {
      return reply.code(415).send({ message: 'Content-Type inválido.' });
    }

    const timestamp = getSingleHeader(request.headers['x-site-timestamp']);
    const signature = getSingleHeader(request.headers['x-site-signature']);
    const keyId = getSingleHeader(request.headers['x-site-key-id']);
    const idempotencyKey = getSingleHeader(request.headers['idempotency-key']);
    const rawBody = rawBodies.get(request);

    if (
      typeof timestamp !== 'string'
      || !/^\d{10}$/.test(timestamp)
      || Math.abs(Math.floor(Date.now() / 1_000) - Number(timestamp)) > MAX_TIMESTAMP_AGE_SECONDS
      || !rawBody
    ) {
      return reply.code(401).send({ message: 'Autenticação do evento inválida.' });
    }

    const validSignature = signature?.startsWith('v2=')
      ? Boolean(jwksUrl && await hasValidWhatsAppAttributionEd25519Signature(signature, keyId, timestamp, rawBody, jwksUrl))
      : hasValidWhatsAppAttributionSignature(signature, timestamp, rawBody, acceptedSecrets);
    if (!validSignature) {
      return reply.code(401).send({ message: 'Autenticação do evento inválida.' });
    }

    const clickEvent = clickEventSchema.parse(request.body);
    if (idempotencyKey !== clickEvent.click_id) {
      return reply.code(400).send({ message: 'Idempotency-Key inválido.' });
    }

    let duplicate = false;
    try {
      await app.prisma.whatsAppClickAttribution.create({
        data: {
          clickId: clickEvent.click_id,
          buttonId: clickEvent.button_id,
          entryPage: clickEvent.entry_page,
          clickPage: clickEvent.click_page,
          firstTouch: clickEvent.attribution.first_touch,
          lastTouch: clickEvent.attribution.last_touch,
          occurredAt: new Date(clickEvent.occurred_at),
        },
      });
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;

      const existing = await app.prisma.whatsAppClickAttribution.findUnique({
        where: { clickId: clickEvent.click_id },
        select: { clickId: true },
      });
      if (!existing) throw error;
      duplicate = true;
    }

    const matchingMessage = await app.prisma.ticketMessage.findFirst({
      where: {
        attributionClickId: clickEvent.click_id,
        direction: 'inbound',
      },
      orderBy: { createdAt: 'asc' },
      select: { ticketId: true },
    });

    if (matchingMessage) {
      await attachWhatsAppAttributionToTicket(app, clickEvent.click_id, matchingMessage.ticketId);
    }

    return reply.code(202).send({ accepted: true, duplicate });
  });
};

