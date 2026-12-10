import type { Prisma, UserRole } from '@prisma/client';

export const permissionDefinitions = [
  { key: 'dashboard.view', group: 'Painel geral', label: 'Visualizar painel geral' },
  { key: 'tickets.view', group: 'Atendimento', label: 'Visualizar atendimento' },
  { key: 'tickets.viewAll', group: 'Atendimento', label: 'Visualizar todos os tickets' },
  { key: 'tickets.viewOthers', group: 'Atendimento', label: 'Visualizar tickets de outros usuarios' },
  { key: 'tickets.viewUnassigned', group: 'Atendimento', label: 'Visualizar tickets sem fila' },
  { key: 'tickets.accept', group: 'Atendimento', label: 'Aceitar atendimentos' },
  { key: 'tickets.reply', group: 'Atendimento', label: 'Responder mensagens' },
  { key: 'tickets.replyUnassigned', group: 'Atendimento', label: 'Responder tickets nao atribuidos ao usuario' },
  { key: 'tickets.nudge', group: 'Atendimento', label: 'Chamar atencao do responsavel' },
  { key: 'tickets.transfer', group: 'Atendimento', label: 'Transferir atendimentos' },
  { key: 'tickets.transferOthers', group: 'Atendimento', label: 'Transferir tickets de outros usuarios' },
  { key: 'tickets.close', group: 'Atendimento', label: 'Encerrar atendimentos' },
  { key: 'tickets.closeWithoutAccept', group: 'Atendimento', label: 'Encerrar tickets sem aceitar atendimento' },
  { key: 'tickets.closedView', group: 'Atendimento', label: 'Visualizar modulo de tickets fechados' },
  { key: 'tickets.relatedHistory', group: 'Atendimento', label: 'Consultar historico de tickets relacionados' },
  { key: 'tickets.merge', group: 'Atendimento', label: 'Combinar tickets' },
  { key: 'tickets.bulkDelete', group: 'Atendimento', label: 'Apagar tickets em lote' },
  { key: 'messages.bulkDelete', group: 'Atendimento', label: 'Apagar mensagens em lote' },
  { key: 'tickets.groups', group: 'Atendimento', label: 'Visualizar grupos' },
  { key: 'channels.view', group: 'Canais e instancias', label: 'Visualizar canais e instancias' },
  { key: 'channels.manage', group: 'Canais e instancias', label: 'Cadastrar e editar instancias' },
  { key: 'quickReplies.view', group: 'Respostas rapidas', label: 'Visualizar respostas rapidas' },
  { key: 'quickReplies.manage', group: 'Respostas rapidas', label: 'Cadastrar e editar respostas rapidas' },
  { key: 'team.view', group: 'Equipe e filas', label: 'Visualizar equipe e filas' },
  { key: 'agents.manage', group: 'Equipe e filas', label: 'Cadastrar e editar usuarios' },
  { key: 'agents.delete', group: 'Equipe e filas', label: 'Excluir usuarios' },
  { key: 'agents.password.manage', group: 'Equipe e filas', label: 'Alterar senhas de usuarios' },
  { key: 'agents.viewBot', group: 'Equipe e filas', label: 'Visualizar agentes de automacao (bot)' },
  { key: 'queues.manage', group: 'Equipe e filas', label: 'Cadastrar e editar filas' },
  { key: 'queues.assign', group: 'Equipe e filas', label: 'Associar agentes as filas' },
  { key: 'queues.viewBot', group: 'Equipe e filas', label: 'Visualizar filas de automacao (bot)' },
  { key: 'api.view', group: 'API', label: 'Visualizar modulo de API' },
  { key: 'api.manage', group: 'API', label: 'Gerenciar tokens da API' },
  { key: 'contacts.view', group: 'Contatos', label: 'Visualizar contatos' },
  { key: 'contacts.manage', group: 'Contatos', label: 'Cadastrar e editar contatos' },
  { key: 'companies.view', group: 'Empresas', label: 'Visualizar empresas' },
  { key: 'companies.manage', group: 'Empresas', label: 'Cadastrar e editar empresas' },
  { key: 'profile.view', group: 'Perfil', label: 'Visualizar perfil' },
  { key: 'activity.view', group: 'Atividade', label: 'Visualizar atividade operacional' },
  { key: 'calendar.view', group: 'Agenda', label: 'Visualizar agenda operacional' },
  { key: 'automations.view', group: 'Automacoes', label: 'Visualizar automacoes' },
  { key: 'automations.manage', group: 'Automacoes', label: 'Criar e editar automacoes' },
  { key: 'settings.view', group: 'Configuracoes', label: 'Visualizar configuracoes' },
] as const;

export type PermissionKey = typeof permissionDefinitions[number]['key'];
export type PermissionMap = Record<PermissionKey, boolean>;

const allKeys = permissionDefinitions.map((item) => item.key) as PermissionKey[];

function buildPermissionMap(value: boolean): PermissionMap {
  return allKeys.reduce((acc, key) => {
    acc[key] = value;
    return acc;
  }, {} as PermissionMap);
}

export function defaultPermissionsForRole(role: UserRole): PermissionMap {
  if (role === 'admin') {
    return buildPermissionMap(true);
  }

  return {
    'dashboard.view': true,
    'tickets.view': true,
    'tickets.viewAll': false,
    'tickets.viewOthers': false,
    'tickets.viewUnassigned': true,
    'tickets.accept': true,
    'tickets.reply': true,
    'tickets.replyUnassigned': false,
    'tickets.nudge': false,
    'tickets.transfer': true,
    'tickets.transferOthers': false,
    'tickets.close': true,
    'tickets.closeWithoutAccept': false,
    'tickets.closedView': false,
    'tickets.relatedHistory': false,
    'tickets.merge': false,
    'tickets.bulkDelete': false,
    'messages.bulkDelete': false,
    'tickets.groups': true,
    'channels.view': true,
    'channels.manage': false,
    'quickReplies.view': true,
    'quickReplies.manage': false,
    'team.view': false,
    'agents.manage': false,
    'agents.delete': false,
    'agents.password.manage': false,
    'agents.viewBot': false,
    'queues.manage': false,
    'queues.assign': false,
    'queues.viewBot': false,
    'api.view': false,
    'api.manage': false,
    'contacts.view': true,
    'contacts.manage': false,
    'companies.view': true,
    'companies.manage': false,
    'profile.view': true,
    'activity.view': true,
    'calendar.view': true,
    'automations.view': false,
    'automations.manage': false,
    'settings.view': false,
  };
}

export function resolvePermissions(role: UserRole, raw: Prisma.JsonValue | null | undefined): PermissionMap {
  const defaults = defaultPermissionsForRole(role);

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults;
  }

  const parsed = { ...defaults };
  for (const key of allKeys) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'boolean') {
      parsed[key] = value;
    }
  }

  const legacyPermissions = raw as Record<string, unknown>;
  if (typeof legacyPermissions['companies.view'] !== 'boolean') {
    parsed['companies.view'] = typeof legacyPermissions['contacts.view'] === 'boolean'
      ? legacyPermissions['contacts.view']
      : defaults['companies.view'];
  }
  if (typeof legacyPermissions['companies.manage'] !== 'boolean') {
    parsed['companies.manage'] = typeof legacyPermissions['contacts.manage'] === 'boolean'
      ? legacyPermissions['contacts.manage']
      : defaults['companies.manage'];
  }

  return parsed;
}

export function permissionsToJson(permissions: Partial<Record<PermissionKey, boolean>>, role: UserRole): Prisma.InputJsonValue {
  const defaults = defaultPermissionsForRole(role);
  const normalized = { ...defaults };

  for (const key of allKeys) {
    const value = permissions[key];
    if (typeof value === 'boolean') {
      normalized[key] = value;
    }
  }

  return normalized as Prisma.InputJsonValue;
}

export function hasPermission(role: UserRole, raw: Prisma.JsonValue | null | undefined, key: PermissionKey): boolean {
  return resolvePermissions(role, raw)[key] === true;
}
