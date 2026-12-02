import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../config/env.js';

const BATCH_SIZE = 5_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

let retentionRunPromise: Promise<WhatsAppAttributionRetentionResult> | null = null;

export type WhatsAppAttributionRetentionResult = {
  deleted: number;
  clearedMessageMarkers: number;
  cutoff: Date;
};

/**
 * Deletes click attribution records after the configured retention period and
 * clears their correlation IDs from messages in the same database statement.
 * Tickets and message content are never deleted or changed.
 */
export function cleanupOldWhatsAppAttributions(
  app: FastifyInstance,
  options: { now?: Date } = {},
): Promise<WhatsAppAttributionRetentionResult> {
  if (retentionRunPromise) return retentionRunPromise;

  const now = options.now ?? new Date();
  const retentionDays = loadEnv().WHATSAPP_ATTRIBUTION_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

  retentionRunPromise = (async () => {
    let deleted = 0;
    let clearedMessageMarkers = 0;

    for (;;) {
      const [batch] = await app.prisma.$queryRaw<Array<{
        deletedCount: bigint;
        clearedCount: bigint;
      }>>`
        WITH expired AS (
          SELECT click_id
          FROM whatsapp_click_attributions
          WHERE received_at < ${cutoff}
          ORDER BY received_at ASC, click_id ASC
          LIMIT ${BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        ), deleted AS (
          DELETE FROM whatsapp_click_attributions AS attribution
          USING expired
          WHERE attribution.click_id = expired.click_id
          RETURNING attribution.click_id
        ), cleared AS (
          UPDATE ticket_messages AS message
          SET attribution_click_id = NULL
          FROM deleted
          WHERE message.attribution_click_id = deleted.click_id
          RETURNING message.id
        )
        SELECT
          (SELECT COUNT(*) FROM deleted) AS "deletedCount",
          (SELECT COUNT(*) FROM cleared) AS "clearedCount"
      `;

      const batchDeleted = Number(batch?.deletedCount ?? 0);
      deleted += batchDeleted;
      clearedMessageMarkers += Number(batch?.clearedCount ?? 0);

      if (batchDeleted < BATCH_SIZE) break;
    }

    if (deleted > 0) {
      app.log.info({
        action: 'whatsapp_attribution_retention_cleanup',
        deleted,
        clearedMessageMarkers,
        retentionDays,
        cutoff: cutoff.toISOString(),
      }, 'Atribuições antigas de WhatsApp removidas.');
    }

    return { deleted, clearedMessageMarkers, cutoff };
  })().finally(() => {
    retentionRunPromise = null;
  });

  return retentionRunPromise;
}

