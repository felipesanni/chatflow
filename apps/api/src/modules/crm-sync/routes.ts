import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../lib/auth-guard.js';
import { loadEnv } from '../../config/env.js';
import { CrmSyncError, pushCompanyToCrm, pushCustomerToCrm, runCrmSync } from '../../lib/crm-sync.js';

export const crmSyncRoutes: FastifyPluginAsync = async (app) => {
  app.get('/crm-sync/status', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'api.manage');
    if (!access) return;

    const env = loadEnv();
    const checkpoints = await app.prisma.crmSyncCheckpoint.findMany({
      orderBy: { resource: 'asc' },
    });

    return {
      enabled: Boolean(env.CRM_API_BASE_URL && env.CRM_API_TOKEN),
      intervalSeconds: env.CRM_SYNC_INTERVAL_SECONDS,
      checkpoints,
    };
  });

  app.post('/crm-sync/run', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'api.manage');
    if (!access) return;
    return runCrmSync(app);
  });

  app.post('/crm-sync/contacts/:customerId/push', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'contacts.manage');
    if (!access) return;

    const params = z.object({ customerId: z.string().uuid() }).parse(request.params);
    try {
      return await pushCustomerToCrm(app, params.customerId);
    } catch (error) {
      if (error instanceof CrmSyncError) {
        return reply.code(error.statusCode).send({ message: error.message });
      }
      app.log.error({ error }, 'Falha ao sincronizar contato com o CRM.');
      return reply.internalServerError('Nao foi possivel sincronizar o contato com o CRM.');
    }
  });

  app.post('/crm-sync/companies/:companyId/push', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'contacts.manage');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    try {
      return await pushCompanyToCrm(app, params.companyId);
    } catch (error) {
      if (error instanceof CrmSyncError) {
        return reply.code(error.statusCode).send({ message: error.message });
      }
      app.log.error({ error }, 'Falha ao sincronizar empresa com o CRM.');
      return reply.internalServerError('Nao foi possivel sincronizar a empresa com o CRM.');
    }
  });
};
