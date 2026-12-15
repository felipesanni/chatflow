import type { FastifyPluginAsync } from 'fastify';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';
import { requireApiAccessToken } from '../../lib/api-token-auth.js';
import { loadEnv } from '../../config/env.js';
import { resolveMcpOAuthUrls } from '../../lib/mcp-oauth.js';
import type { PermissionKey } from '../../lib/permissions.js';

function jsonToolResult(statusCode: number, body: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
    isError: statusCode >= 400,
  };
}

export const mcpRoutes: FastifyPluginAsync = async (app) => {
  app.post('/mcp', async (request, reply) => {
    const oauthUrls = resolveMcpOAuthUrls(loadEnv());
    const accessToken = await requireApiAccessToken(app, request, reply, 'read', {
      resourceMetadataUrl: oauthUrls.resourceMetadataUrl,
      scope: 'mcp:read',
    });
    if (!accessToken) return;

    const authorization = request.headers.authorization;
    if (!authorization) return reply.unauthorized('Token Bearer obrigatorio.');

    const callExternal = async (method: 'GET' | 'POST', path: string, payload?: unknown) => {
      const response = await app.inject({
        method,
        url: `/api/external/${path}`,
        headers: {
          authorization,
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      });
      let result: unknown;
      try {
        result = response.json();
      } catch {
        result = { message: response.body || 'A API externa retornou uma resposta vazia.' };
      }
      return jsonToolResult(response.statusCode, result);
    };

    const server = new McpServer({ name: 'chatflow', version: '1.0.0' });
    const listArgs = { search: z.string().optional(), limit: z.number().int().min(1).max(200).optional() };
    const canUsePermission = (permission: PermissionKey) => !accessToken.oauthUserPermissions || accessToken.oauthUserPermissions[permission];

    if (canUsePermission('tickets.view')) {
    server.registerTool('get_ticket_attachment', {
      title: 'Ler anexo de ticket',
      description: 'Recupera o anexo pela integração do ChatFlow. Para reproduzir ou baixar áudio OGG/Opus, use delivery=url para obter um link temporário. Somente leitura, até 12 MiB.',
      inputSchema: {
        ticketId: z.string().uuid(), attachmentId: z.string().uuid(),
        delivery: z.enum(['inline', 'url']).optional().describe('Use url para um link temporário de áudio OGG/Opus. Por padrão retorna o arquivo incorporado e, para OGG, também o link.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    }, async ({ ticketId, attachmentId, delivery }) => {
      const getDownloadUrl = () => callExternal('GET', `tickets/${ticketId}/attachments/${attachmentId}/download-url`);
      if (delivery === 'url') return getDownloadUrl();
      const response = await app.inject({
        method: 'GET',
        url: `/api/external/tickets/${ticketId}/attachments/${attachmentId}`,
        headers: { authorization },
      });
      if (response.statusCode >= 400) {
        let error: unknown;
        try { error = response.json(); } catch { error = { code: 'attachment_unavailable', message: 'Falha ao recuperar o anexo.' }; }
        return jsonToolResult(response.statusCode, error);
      }
      const mimeType = String(response.headers['content-type'] ?? '').split(';')[0];
      const encodedName = response.headers['x-chatflow-attachment-name'];
      if (typeof encodedName !== 'string' || !mimeType) {
        return jsonToolResult(502, { code: 'attachment_invalid', message: 'Resposta de anexo inválida.' });
      }
      const bytes = response.rawPayload;
      const fileName = Buffer.from(encodedName, 'base64url').toString('utf8');
      const metadata = { ticketId, attachmentId, fileName, mimeType, sizeBytes: bytes.length };
      const data = bytes.toString('base64');
      const file = mimeType.startsWith('image/')
        ? { type: 'image' as const, mimeType, data }
        : mimeType.startsWith('audio/')
          ? { type: 'audio' as const, mimeType, data }
          : { type: 'resource' as const, resource: {
              uri: `chatflow://tickets/${ticketId}/attachments/${attachmentId}`,
              mimeType, blob: data,
            } };
      const content = [{ type: 'text' as const, text: JSON.stringify(metadata) }, file];
      if (!delivery && mimeType === 'audio/ogg') {
        const link = await getDownloadUrl();
        if (!link.isError) content.push(link.content[0]);
      }
      return { content };
    });

    server.registerTool('list_tickets', {
      title: 'Listar tickets',
      description: 'Lista tickets acessíveis ao token, com filtros de status, contato, fila, agente e instância.',
      inputSchema: {
        search: z.string().optional(),
        status: z.enum(['open', 'pending', 'closed']).optional(),
        phone: z.string().optional(),
        queueId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
        agentId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
        whatsappInstanceId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    }, async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) {
        if (value !== undefined) params.set(key, String(value));
      }
      return callExternal('GET', `tickets?${params.toString()}`);
    });

    server.registerTool('list_ticket_messages', {
      title: 'Ler mensagens de um ticket',
      description: 'Lê mensagens de uma conversa acessível ao token, em ordem cronológica.',
      inputSchema: { ticketId: z.string().uuid(), limit: z.number().int().min(1).max(500).optional(), cursor: z.string().optional() },
      annotations: { readOnlyHint: true },
    }, async ({ ticketId, limit, cursor }) => {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set('limit', String(limit));
      if (cursor) params.set('cursor', cursor);
      return callExternal('GET', `tickets/${ticketId}/messages?${params.toString()}`);
    });

    server.registerTool('list_new_messages', {
      title: 'Acompanhar mensagens novas',
      description: 'Retorna mensagens novas após o cursor informado. Guarde nextCursor e envie-o na próxima chamada para continuar a leitura sem duplicar mensagens.',
      inputSchema: {
        after: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        direction: z.enum(['inbound', 'outbound', 'system']).optional(),
        ticketId: z.string().uuid().optional(),
      },
      annotations: { readOnlyHint: true },
    }, async ({ after, limit, direction, ticketId }) => {
      const params = new URLSearchParams();
      if (after) params.set('after', after);
      if (limit !== undefined) params.set('limit', String(limit));
      if (direction) params.set('direction', direction);
      if (ticketId) params.set('ticketId', ticketId);
      return callExternal('GET', `messages?${params.toString()}`);
    });
    }

    if (canUsePermission('contacts.view')) {
    server.registerTool('list_customers', {
      title: 'Listar contatos',
      description: 'Lista contatos que aparecem em tickets dentro do escopo deste token.',
      inputSchema: { ...listArgs, phone: z.string().optional() },
      annotations: { readOnlyHint: true },
    }, async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined) params.set(key, String(value));
      return callExternal('GET', `customers?${params.toString()}`);
    });
    }

    if (canUsePermission('team.view')) {
    server.registerTool('list_agents', {
      title: 'Listar agentes',
      description: 'Lista os agentes liberados para este token.',
      inputSchema: listArgs,
      annotations: { readOnlyHint: true },
    }, async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined) params.set(key, String(value));
      return callExternal('GET', `users?${params.toString()}`);
    });

    server.registerTool('list_queues', {
      title: 'Listar filas',
      description: 'Lista as filas liberadas para este token.',
      inputSchema: listArgs,
      annotations: { readOnlyHint: true },
    }, async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined) params.set(key, String(value));
      return callExternal('GET', `queues?${params.toString()}`);
    });
    }

    if (canUsePermission('channels.view')) {
    server.registerTool('list_instances', {
      title: 'Listar instâncias WhatsApp',
      description: 'Lista as instâncias WhatsApp liberadas para este token.',
      inputSchema: listArgs,
      annotations: { readOnlyHint: true },
    }, async (args) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(args)) if (value !== undefined) params.set(key, String(value));
      return callExternal('GET', `instances?${params.toString()}`);
    });
    }

    if (accessToken.accessMode === 'read_write' && canUsePermission('tickets.reply')) {
      server.registerTool('reply_to_ticket', {
        title: 'Responder ticket',
        description: 'Envia uma mensagem para um ticket acessível pelo token.',
        inputSchema: { ticketId: z.string().uuid(), body: z.string().min(1), replyToMessageId: z.string().uuid().optional() },
        annotations: { readOnlyHint: false, destructiveHint: false },
      }, async ({ ticketId, body, replyToMessageId }) => callExternal('POST', `tickets/${ticketId}/messages`, { body, replyToMessageId }));
    }

    if (accessToken.accessMode === 'read_write' && canUsePermission('tickets.reply')) {
      server.registerTool('send_message', {
        title: 'Iniciar conversa',
        description: 'Inicia ou continua uma conversa pelo WhatsApp. A identidade de envio vem do responsável cadastrado no token.',
        inputSchema: {
          phone: z.string().min(8),
          body: z.string().min(1),
          whatsappInstanceId: z.union([z.string().uuid(), z.number().int().positive()]),
          queueId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
          customerName: z.string().max(160).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      }, async (args) => callExternal('POST', 'messages/send', args));
    }

    if (accessToken.accessMode === 'read_write' && canUsePermission('tickets.transfer')) {
      server.registerTool('transfer_ticket', {
        title: 'Transferir ticket',
        description: 'Transfere um ticket acessível pelo token para uma fila, um agente ou ambos, dentro dos limites deste token.',
        inputSchema: {
          ticketId: z.string().uuid(),
          agentId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
          queueId: z.union([z.string().uuid(), z.number().int().positive()]).optional(),
          note: z.string().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false },
      }, async ({ ticketId, ...body }) => {
        if (body.agentId === undefined && body.queueId === undefined) {
          return jsonToolResult(400, { message: 'Informe agente, fila ou ambos.' });
        }
        return callExternal('POST', `tickets/${ticketId}/transfer`, body);
      });
    }

    if (accessToken.canMergeTickets && canUsePermission('tickets.merge')) {
      server.registerTool('merge_tickets', {
        title: 'Mesclar tickets',
        description: 'Mescla tickets individuais arquivados do mesmo contato e instância em um ticket principal.',
        inputSchema: { primaryTicketId: z.string().uuid(), duplicateTicketIds: z.array(z.string().uuid()).min(1).max(50) },
        annotations: { readOnlyHint: false, destructiveHint: true },
      }, async (args) => callExternal('POST', 'tickets/merge', args));
    }

    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      app.log.error({ error }, 'Falha ao processar requisição MCP.');
      if (!reply.sent) return reply.code(500).send({ message: 'Falha ao processar a requisição MCP.' });
    }
  });

  for (const method of ['GET', 'DELETE'] as const) {
    app.route({
      method,
      url: '/mcp',
      handler: async (_request, reply) => reply.code(405).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Este endpoint MCP stateless aceita apenas POST.' },
        id: null,
      }),
    });
  }
};
