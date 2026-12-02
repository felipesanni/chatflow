import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { cleanupOldWhatsAppAttributions } from '../lib/whatsapp-attribution-retention.js';

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const RETENTION_START_DELAY_MS = 15_000;

export const whatsappAttributionRuntimePlugin = fp(async (app: FastifyInstance) => {
  const runRetention = async () => {
    try {
      await cleanupOldWhatsAppAttributions(app);
    } catch (error) {
      app.log.error(
        { action: 'whatsapp_attribution_retention_failed', error },
        'Falha ao limpar atribuições antigas de WhatsApp.',
      );
    }
  };

  const startupTimer = setTimeout(() => {
    void runRetention();
  }, RETENTION_START_DELAY_MS);

  const retentionInterval = setInterval(() => {
    void runRetention();
  }, RETENTION_INTERVAL_MS);

  app.addHook('onClose', async () => {
    clearTimeout(startupTimer);
    clearInterval(retentionInterval);
  });
});

