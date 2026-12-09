import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { loadEnv } from '../config/env.js';
import { runCrmSync } from '../lib/crm-sync.js';

export const crmSyncRuntimePlugin = fp(async (app: FastifyInstance) => {
  const env = loadEnv();
  if (!env.CRM_API_BASE_URL || !env.CRM_API_TOKEN) {
    app.log.info('Sincronizacao do CRM desativada: configure CRM_API_BASE_URL e CRM_API_TOKEN.');
    return;
  }

  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await runCrmSync(app);
      if (result.status === 'partial') {
        app.log.warn({ result }, 'Sincronizacao do CRM terminou parcialmente.');
      } else {
        app.log.info({ result }, 'Sincronizacao do CRM concluida.');
      }
    } catch (error) {
      app.log.error({ error }, 'Falha ao sincronizar empresas e contatos com o CRM.');
    } finally {
      running = false;
    }
  };

  const initialTimer = setTimeout(() => void run(), 15_000);
  const interval = setInterval(() => void run(), env.CRM_SYNC_INTERVAL_SECONDS * 1000);
  initialTimer.unref();
  interval.unref();

  app.addHook('onClose', async () => {
    clearTimeout(initialTimer);
    clearInterval(interval);
  });
});
