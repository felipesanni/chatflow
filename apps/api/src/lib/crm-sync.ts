import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { CrmApiClient, CrmApiError, type CrmRecord, type CrmResource } from './crm-api-client.js';
import { loadEnv } from '../config/env.js';
import { normalizePhoneNumber, resolveCustomerByPhone } from './customer-phone-identity.js';

const SYNC_OVERLAP_MS = 2 * 60 * 1000;
const FULL_COMPANY_RECONCILIATION_INTERVAL_MS = 24 * 60 * 60 * 1000;
type SyncCheckpointResource = CrmResource | 'companies_reconciliation';

export class CrmSyncError extends Error {
  constructor(message: string, public readonly statusCode = 502) {
    super(message);
    this.name = 'CrmSyncError';
  }
}

type SyncStats = {
  imported: number;
  updated: number;
  linkedByPhone: number;
  pushed: number;
  conflicts: number;
};

export type CrmSyncResult = {
  status: 'disabled' | 'success' | 'partial';
  startedAt: string;
  finishedAt: string;
  companies: SyncStats;
  contacts: SyncStats;
  error?: string;
};

const activeRuns = new WeakMap<FastifyInstance, Promise<CrmSyncResult>>();

function getClient() {
  const env = loadEnv();
  if (!env.CRM_API_BASE_URL || !env.CRM_API_TOKEN) return null;
  return new CrmApiClient(env.CRM_API_BASE_URL, env.CRM_API_TOKEN);
}

function asText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function asDigits(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\D+/g, '') : '';
}

function parseRemoteDate(value: unknown): Date | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  if (value && typeof value === 'object') {
    const parts = value as Record<string, unknown>;
    const seconds = typeof parts.seconds === 'number' ? parts.seconds
      : typeof parts._seconds === 'number' ? parts._seconds : null;
    const nanos = typeof parts.nanoseconds === 'number' ? parts.nanoseconds
      : typeof parts._nanoseconds === 'number' ? parts._nanoseconds : 0;
    if (seconds !== null) return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
  }
  return null;
}

function phoneMatchCandidates(value: unknown) {
  const digits = asDigits(value);
  if (!digits) return [];
  const candidates = new Set([digits, '+' + digits]);
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    candidates.add(digits.slice(2));
    candidates.add('+' + digits.slice(2));
  } else if (digits.length === 10 || digits.length === 11) {
    candidates.add('55' + digits);
    candidates.add('+55' + digits);
  }
  return [...candidates];
}

function newStats(): SyncStats {
  return { imported: 0, updated: 0, linkedByPhone: 0, pushed: 0, conflicts: 0 };
}

async function upsertRemoteCompany(app: FastifyInstance, record: CrmRecord, syncedAt = new Date()) {
  const byCrmId = await app.prisma.company.findUnique({ where: { crmCompanyId: record.id } });
  let existing = byCrmId;
  const cnpj = asDigits(record.cnpj);
  if (!existing && cnpj) {
    const matches = await app.prisma.company.findMany({ where: { cnpj }, take: 2 });
    if (matches.length === 1 && !matches[0]!.crmCompanyId) existing = matches[0]!;
  }

  const data = {
    name: asText(record.name) ?? 'Empresa sem nome',
    tradeName: asText(record.tradeName),
    logoUrl: asText(record.logoUrl),
    type: asText(record.type),
    status: asText(record.status) ?? 'active',
    blockReason: asText(record.blockReason),
    cnaeCode: asText(record.cnaeCode),
    cnaeDescription: asText(record.cnaeDescription),
    cnpj: cnpj || null,
    phone: asText(record.phone),
    phoneNormalized: asText(record.phoneNormalized),
    email: asText(record.email),
    emailNormalized: asText(record.emailNormalized),
    website: asText(record.website),
    addressStreet: asText(record.addressStreet),
    addressNumber: asText(record.addressNumber),
    addressComplement: asText(record.addressComplement),
    addressDistrict: asText(record.addressDistrict),
    addressCity: asText(record.addressCity),
    addressState: asText(record.addressState),
    addressZipCode: asText(record.addressZipCode),
    segment: asText(record.segment),
    companySize: asText(record.companySize),
    employeeCount: typeof record.employeeCount === 'number' && Number.isInteger(record.employeeCount) ? record.employeeCount : null,
    crmUpdatedAt: parseRemoteDate(record.updatedAt),
    crmSyncedAt: syncedAt,
    crmSyncEnabled: existing?.crmSyncEnabled ?? false,
    updatedAt: syncedAt,
  };

  if (existing) {
    const company = await app.prisma.company.update({
      where: { id: existing.id },
      data: { ...data, crmCompanyId: record.id },
    });
    await app.prisma.$executeRawUnsafe(
      'UPDATE customers AS contact SET company_name = $1 FROM company_contacts AS link WHERE link.customer_id = contact.id AND link.company_id = $2::uuid AND link.is_primary = TRUE',
      company.name,
      company.id,
    );
    return { company, created: false };
  }

  const company = await app.prisma.company.create({
    data: { id: randomUUID(), crmCompanyId: record.id, ...data, createdAt: syncedAt },
  });
  return { company, created: true };
}

async function syncRemoteCompanyContactLinks(app: FastifyInstance, customerId: string, contact: CrmRecord) {
  const primaryCrmId = asText(contact.companyId);
  const associatedIds = Array.isArray(contact.associatedCompanyIds)
    ? contact.associatedCompanyIds.filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    : [];
  const remoteCompanyIds = [...new Set([...(primaryCrmId ? [primaryCrmId] : []), ...associatedIds])];
  const companies = remoteCompanyIds.length
    ? await app.prisma.company.findMany({
        where: { crmCompanyId: { in: remoteCompanyIds } },
        select: { id: true, crmCompanyId: true, name: true },
      })
    : [];
  const companyByCrmId = new Map(companies.flatMap((company) => company.crmCompanyId
    ? [[company.crmCompanyId, company] as const]
    : []));
  const links = remoteCompanyIds.flatMap((crmCompanyId) => {
    const company = companyByCrmId.get(crmCompanyId);
    return company ? [{ companyId: company.id, customerId, isPrimary: crmCompanyId === primaryCrmId }] : [];
  });

  await app.prisma.$transaction(async (transaction) => {
    await transaction.companyContact.deleteMany({ where: { customerId } });
    if (links.length) await transaction.companyContact.createMany({ data: links });
    const primary = primaryCrmId ? companyByCrmId.get(primaryCrmId) : null;
    await transaction.customer.update({
      where: { id: customerId },
      data: { companyName: primary?.name ?? null },
    });
  });
}

async function touchLinkedContacts(app: FastifyInstance, companyId: string) {
  await app.prisma.customer.updateMany({
    where: { companyLinks: { some: { companyId } } },
    data: { updatedAt: new Date() },
  });
}

async function upsertRemoteContact(app: FastifyInstance, record: CrmRecord, syncedAt = new Date()) {
  const phone = normalizePhoneNumber(record.phone) ?? normalizePhoneNumber(record.phoneNormalized);
  if (!phone) return { created: false, updated: false, linkedByPhone: false, conflict: true };

  const byCrmId = await app.prisma.customer.findUnique({ where: { crmContactId: record.id } });
  const buildData = (existing: any | null) => ({
    crmContactId: record.id,
    name: asText(record.name) ?? existing?.name ?? phone,
    phoneE164: phone,
    email: asText(record.email),
    isFinancialContact: record.isFinancialContact === true,
    companyName: null,
    crmUpdatedAt: parseRemoteDate(record.updatedAt),
    crmSyncedAt: syncedAt,
    crmSyncEnabled: existing?.crmSyncEnabled ?? false,
    updatedAt: syncedAt,
  });
  const resolution = await resolveCustomerByPhone(app.prisma, phone, {
    preferredCustomerId: byCrmId?.id,
    expectedCrmContactId: record.id,
    createData: {
      id: randomUUID(),
      ...buildData(null),
      avatarUrl: asText(record.avatarUrl),
      notes: null,
      isNameManuallySet: false,
      createdAt: syncedAt,
    },
    updateExisting: (transaction, existing) => transaction.customer.update({
      where: { id: existing.id },
      data: buildData(existing),
    }),
  });
  if (resolution.conflict || !resolution.customer) {
    return { created: false, updated: false, linkedByPhone: false, conflict: true };
  }
  const customer = resolution.customer;
  const created = Boolean(resolution.created);
  const linkedByPhone = !byCrmId && !created;

  await syncRemoteCompanyContactLinks(app, customer.id, record);
  return { created, updated: !created, linkedByPhone, conflict: false };
}

async function collectChangedRecords(client: CrmApiClient, resource: CrmResource, from: Date | undefined, to: Date) {
  const records: CrmRecord[] = [];
  let cursor: string | null = null;
  let pageCount = 0;
  do {
    const page = await client.listPage(resource, { from, to, cursor });
    records.push(...page.items);
    cursor = page.nextCursor;
    pageCount += 1;
    if (pageCount > 10_000) throw new CrmSyncError('CRM_SYNC_TOO_MANY_PAGES_' + resource.toUpperCase());
    if (!page.hasMore) break;
    if (!cursor) throw new CrmSyncError('CRM_SYNC_CURSOR_MISSING_' + resource.toUpperCase());
  } while (cursor);
  return records;
}

async function saveCheckpoint(
  app: FastifyInstance,
  resource: SyncCheckpointResource,
  values: { lastSyncedAt?: Date | null; lastAttemptAt: Date; lastError?: string | null; lastStats?: SyncStats },
) {
  await app.prisma.crmSyncCheckpoint.upsert({
    where: { resource },
    create: {
      resource,
      lastAttemptAt: values.lastAttemptAt,
      lastSyncedAt: values.lastSyncedAt ?? null,
      lastError: values.lastError ?? null,
      lastStats: (values.lastStats as any) ?? undefined,
      updatedAt: values.lastAttemptAt,
    },
    update: {
      lastAttemptAt: values.lastAttemptAt,
      ...(values.lastSyncedAt !== undefined ? { lastSyncedAt: values.lastSyncedAt } : {}),
      ...(values.lastError !== undefined ? { lastError: values.lastError } : {}),
      ...(values.lastStats !== undefined ? { lastStats: values.lastStats as any } : {}),
      updatedAt: values.lastAttemptAt,
    },
  });
}

async function syncCompaniesFromCrm(app: FastifyInstance, client: CrmApiClient, stats: SyncStats) {
  const [checkpoint, reconciliationCheckpoint] = await Promise.all([
    app.prisma.crmSyncCheckpoint.findUnique({ where: { resource: 'companies' } }),
    app.prisma.crmSyncCheckpoint.findUnique({ where: { resource: 'companies_reconciliation' } }),
  ]);
  const now = new Date();
  const fullReconciliationDue = !reconciliationCheckpoint?.lastSyncedAt ||
    now.getTime() - reconciliationCheckpoint.lastSyncedAt.getTime() >= FULL_COMPANY_RECONCILIATION_INTERVAL_MS;
  const from = !fullReconciliationDue && checkpoint?.lastSyncedAt
    ? new Date(checkpoint.lastSyncedAt.getTime() - SYNC_OVERLAP_MS)
    : undefined;
  await saveCheckpoint(app, 'companies', { lastAttemptAt: now });
  if (fullReconciliationDue) {
    await saveCheckpoint(app, 'companies_reconciliation', { lastAttemptAt: now });
  }
  try {
    const records = await collectChangedRecords(client, 'companies', from, now);
    for (const record of records) {
      try {
        const result = await upsertRemoteCompany(app, record, now);
        if (result.created) stats.imported += 1;
        else stats.updated += 1;
      } catch (error) {
        if ((error as { code?: string })?.code === 'P2002') {
          stats.conflicts += 1;
          continue;
        }
        throw error;
      }
    }
    const lastError = stats.conflicts ? stats.conflicts + ' conflito(s) ao associar empresas.' : null;
    await saveCheckpoint(app, 'companies', {
      lastAttemptAt: now,
      lastSyncedAt: now,
      lastError,
      lastStats: stats,
    });
    if (fullReconciliationDue) {
      await saveCheckpoint(app, 'companies_reconciliation', {
        lastAttemptAt: now,
        lastSyncedAt: now,
        lastError,
        lastStats: stats,
      });
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Falha ao sincronizar empresas do CRM.';
    await saveCheckpoint(app, 'companies', {
      lastAttemptAt: now,
      lastError: errorMessage,
      lastStats: stats,
    });
    if (fullReconciliationDue) {
      await saveCheckpoint(app, 'companies_reconciliation', {
        lastAttemptAt: now,
        lastError: errorMessage,
        lastStats: stats,
      });
    }
    throw error;
  }
}

async function syncContactsFromCrm(app: FastifyInstance, client: CrmApiClient, stats: SyncStats) {
  const checkpoint = await app.prisma.crmSyncCheckpoint.findUnique({ where: { resource: 'contacts' } });
  const now = new Date();
  const from = checkpoint?.lastSyncedAt ? new Date(checkpoint.lastSyncedAt.getTime() - SYNC_OVERLAP_MS) : undefined;
  await saveCheckpoint(app, 'contacts', { lastAttemptAt: now });
  try {
    const records = await collectChangedRecords(client, 'contacts', from, now);
    for (const record of records) {
      const result = await upsertRemoteContact(app, record, now);
      if (result.created) stats.imported += 1;
      if (result.updated) stats.updated += 1;
      if (result.linkedByPhone) stats.linkedByPhone += 1;
      if (result.conflict) stats.conflicts += 1;
    }
    await saveCheckpoint(app, 'contacts', {
      lastAttemptAt: now,
      lastSyncedAt: now,
      lastError: stats.conflicts ? stats.conflicts + ' conflito(s) ao associar contatos.' : null,
      lastStats: stats,
    });
  } catch (error) {
    await saveCheckpoint(app, 'contacts', {
      lastAttemptAt: now,
      lastError: error instanceof Error ? error.message : 'Falha ao sincronizar contatos do CRM.',
      lastStats: stats,
    });
    throw error;
  }
}

async function dirtyRecordIds(app: FastifyInstance, resource: CrmResource) {
  const table = resource === 'companies' ? 'companies' : 'customers';
  const externalId = resource === 'companies' ? 'crm_company_id' : 'crm_contact_id';
  return app.prisma.$queryRawUnsafe<Array<{ id: string }>>(
    'SELECT id::text AS id FROM ' + table
      + ' WHERE crm_sync_enabled = TRUE'
      + ' AND (' + externalId + ' IS NULL OR updated_at > COALESCE(crm_synced_at, $1::timestamptz))'
      + ' ORDER BY updated_at ASC LIMIT $2',
    new Date(0),
    200,
  );
}

function companySyncPayload(company: {
  name: string;
  tradeName: string | null;
  logoUrl: string | null;
  type: string | null;
  status: string;
  blockReason: string | null;
  cnaeCode: string | null;
  cnaeDescription: string | null;
  cnpj: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  addressStreet: string | null;
  addressNumber: string | null;
  addressComplement: string | null;
  addressDistrict: string | null;
  addressCity: string | null;
  addressState: string | null;
  addressZipCode: string | null;
  segment: string | null;
  companySize: string | null;
  employeeCount: number | null;
}) {
  return {
    name: company.name,
    tradeName: company.tradeName,
    logoUrl: company.logoUrl,
    type: company.type,
    status: company.status,
    blockReason: company.blockReason,
    cnaeCode: company.cnaeCode,
    cnaeDescription: company.cnaeDescription,
    cnpj: company.cnpj,
    phone: company.phone,
    email: company.email,
    website: company.website,
    addressStreet: company.addressStreet,
    addressNumber: company.addressNumber,
    addressComplement: company.addressComplement,
    addressDistrict: company.addressDistrict,
    addressCity: company.addressCity,
    addressState: company.addressState,
    addressZipCode: company.addressZipCode,
    segment: company.segment,
    companySize: company.companySize,
    employeeCount: company.employeeCount,
  };
}

async function pushOneCompanyToCrm(app: FastifyInstance, client: CrmApiClient, companyId: string, stats?: SyncStats) {
  let company = await app.prisma.company.findUnique({ where: { id: companyId } });
  if (!company) throw new CrmSyncError('CHATFLOW_COMPANY_NOT_FOUND', 404);

  if (!company.crmCompanyId) {
    if (company.cnpj) {
      const matches = (await client.listByCnpj(company.cnpj))
        .filter((record) => asDigits(record.cnpj) === asDigits(company!.cnpj));
      if (matches.length > 1) throw new CrmSyncError('CRM_COMPANY_CNPJ_MATCH_AMBIGUOUS', 409);
      if (matches.length === 1) {
        const matched = matches[0]!;
        await app.prisma.company.update({ where: { id: company.id }, data: { crmCompanyId: matched.id } });
        await upsertRemoteCompany(app, matched);
        await touchLinkedContacts(app, company.id);
        if (stats) stats.updated += 1;
        return { status: 'linked' as const, crmCompanyId: matched.id };
      }
    }

    const created = await client.createRecord(
      'companies',
      companySyncPayload(company),
      'chatflow-company:' + company.id,
    );
    await app.prisma.company.update({ where: { id: company.id }, data: { crmCompanyId: created.data.id } });
    await upsertRemoteCompany(app, created.data);
    await touchLinkedContacts(app, company.id);
    if (stats) stats.pushed += 1;
    return { status: 'created' as const, crmCompanyId: created.data.id };
  }

  const remote = await client.getRecord('companies', company.crmCompanyId);
  const remoteUpdatedAt = parseRemoteDate(remote.data.updatedAt);
  if (!remote.etag) throw new CrmSyncError('CRM_API_COMPANY_ETAG_REQUIRED');
  if (!company.crmUpdatedAt || (remoteUpdatedAt && remoteUpdatedAt > company.crmUpdatedAt)) {
    await upsertRemoteCompany(app, remote.data, new Date());
    if (stats) stats.updated += 1;
    return { status: 'crm_wins' as const, crmCompanyId: company.crmCompanyId };
  }

  const updated = await client.patchRecord(
    'companies',
    company.crmCompanyId,
    companySyncPayload(company),
    remote.etag,
  );
  const syncedAt = new Date();
  await app.prisma.company.update({
    where: { id: company.id },
    data: {
      crmUpdatedAt: parseRemoteDate(updated.data.updatedAt) ?? syncedAt,
      crmSyncedAt: syncedAt,
      updatedAt: syncedAt,
    },
  });
  if (stats) stats.pushed += 1;
  return { status: 'pushed' as const, crmCompanyId: company.crmCompanyId };
}

export async function pushCompanyToCrm(app: FastifyInstance, companyId: string) {
  const client = getClient();
  if (!client) throw new CrmSyncError('CRM_INTEGRATION_NOT_CONFIGURED', 503);
  await app.prisma.company.update({
    where: { id: companyId },
    data: { crmSyncEnabled: true },
  }).catch((error) => {
    if ((error as { code?: string })?.code === 'P2025') throw new CrmSyncError('CHATFLOW_COMPANY_NOT_FOUND', 404);
    throw error;
  });
  return pushOneCompanyToCrm(app, client, companyId);
}

async function pushDirtyCompanies(app: FastifyInstance, client: CrmApiClient, stats: SyncStats) {
  const ids = await dirtyRecordIds(app, 'companies');
  for (const { id } of ids) {
    try {
      await pushOneCompanyToCrm(app, client, id, stats);
    } catch (error) {
      if (isRecoverableRecordConflict(error)) {
        stats.conflicts += 1;
        app.log.warn({ recordId: id, code: recordErrorCode(error) }, 'Empresa ignorada durante a sincronizacao com o CRM.');
        continue;
      }
      throw error;
    }
  }
}

async function buildContactPayload(app: FastifyInstance, customerId: string) {
  const customer = await app.prisma.customer.findUnique({
    where: { id: customerId },
    include: { companyLinks: { include: { company: true } } },
  });
  if (!customer) throw new CrmSyncError('CHATFLOW_CONTACT_NOT_FOUND', 404);
  const remoteLinks = customer.companyLinks
    .filter((link) => Boolean(link.company.crmCompanyId))
    .map((link) => ({ crmCompanyId: link.company.crmCompanyId!, isPrimary: link.isPrimary }));
  const primary = remoteLinks.find((link) => link.isPrimary);
  return {
    customer,
    payload: {
      name: customer.name,
      email: customer.email,
      phone: customer.phoneE164 ?? '',
      isFinancialContact: customer.isFinancialContact,
      companyId: primary?.crmCompanyId ?? '',
      associatedCompanyIds: remoteLinks.filter((link) => link.crmCompanyId !== primary?.crmCompanyId).map((link) => link.crmCompanyId),
    },
  };
}

async function pushOneCustomerToCrm(app: FastifyInstance, client: CrmApiClient, customerId: string, stats?: SyncStats) {
  const { customer, payload } = await buildContactPayload(app, customerId);
  if (!payload.phone) throw new CrmSyncError('CHATFLOW_CONTACT_PHONE_REQUIRED', 400);
  if (!customer.crmContactId) throw new CrmSyncError('CHATFLOW_CONTACT_NOT_LINKED_TO_CRM', 409);
  const remote = await client.getRecord('contacts', customer.crmContactId);
  const remoteUpdatedAt = parseRemoteDate(remote.data.updatedAt);
  if (!remote.etag) throw new CrmSyncError('CRM_API_CONTACT_ETAG_REQUIRED');
  if (!customer.crmUpdatedAt || (remoteUpdatedAt && remoteUpdatedAt > customer.crmUpdatedAt)) {
    await upsertRemoteContact(app, remote.data, new Date());
    if (stats) stats.updated += 1;
    return { status: 'crm_wins' as const, crmContactId: customer.crmContactId };
  }
  const updated = await client.patchRecord('contacts', customer.crmContactId, payload, remote.etag);
  const syncedAt = new Date();
  await app.prisma.customer.update({
    where: { id: customer.id },
    data: {
      crmUpdatedAt: parseRemoteDate(updated.data.updatedAt) ?? syncedAt,
      crmSyncedAt: syncedAt,
      updatedAt: syncedAt,
    },
  });
  if (stats) stats.pushed += 1;
  return { status: 'pushed' as const, crmContactId: customer.crmContactId };
}

async function pushOrCreateCustomerToCrm(app: FastifyInstance, client: CrmApiClient, customerId: string, stats?: SyncStats) {
  const customer = await app.prisma.customer.findUnique({
    where: { id: customerId },
    include: { companyLinks: { include: { company: true } } },
  });
  if (!customer) throw new CrmSyncError('CHATFLOW_CONTACT_NOT_FOUND', 404);
  if (customer.crmContactId) return pushOneCustomerToCrm(app, client, customerId, stats);
  if (!asDigits(customer.phoneE164)) throw new CrmSyncError('CHATFLOW_CONTACT_PHONE_REQUIRED', 400);

  const matchesById = new Map<string, CrmRecord>();
  const phoneKeys = new Set(phoneMatchCandidates(customer.phoneE164).map(asDigits));
  for (const candidate of [...new Set(phoneMatchCandidates(customer.phoneE164))]) {
    const matches = await client.listByPhone(candidate);
    for (const match of matches) {
      if (phoneKeys.has(asDigits(match.phone ?? match.phoneNormalized))) matchesById.set(match.id, match);
    }
  }
  if (matchesById.size > 1) throw new CrmSyncError('CRM_CONTACT_PHONE_MATCH_AMBIGUOUS', 409);
  if (matchesById.size === 1) {
    const match = [...matchesById.values()][0]!;
    const linked = await upsertRemoteContact(app, match);
    if (linked.conflict) throw new CrmSyncError('CRM_CONTACT_PHONE_MATCH_CONFLICT', 409);
    await app.prisma.customer.update({ where: { id: customerId }, data: { crmSyncEnabled: true } });
    if (stats) stats.linkedByPhone += 1;
    return { status: 'linked' as const, crmContactId: match.id };
  }

  const payload = (await buildContactPayload(app, customerId)).payload;
  try {
    const created = await client.createRecord('contacts', payload, 'chatflow-contact:' + customer.id);
    const linked = await upsertRemoteContact(app, created.data);
    if (linked.conflict) throw new CrmSyncError('CRM_CONTACT_CREATED_BUT_LOCAL_LINK_CONFLICT', 409);
    await app.prisma.customer.update({ where: { id: customerId }, data: { crmSyncEnabled: true } });
    if (stats) stats.pushed += 1;
    return { status: 'created' as const, crmContactId: created.data.id };
  } catch (error) {
    if (error instanceof CrmApiError && error.statusCode === 409) {
      throw new CrmSyncError('CRM_CONTACT_CREATE_CONFLICT', 409);
    }
    throw error;
  }
}

export async function pushCustomerToCrm(app: FastifyInstance, customerId: string) {
  const client = getClient();
  if (!client) throw new CrmSyncError('CRM_INTEGRATION_NOT_CONFIGURED', 503);
  const customer = await app.prisma.customer.findUnique({ where: { id: customerId }, select: { crmContactId: true } });
  if (!customer) throw new CrmSyncError('CHATFLOW_CONTACT_NOT_FOUND', 404);
  if (customer.crmContactId) {
    await app.prisma.customer.update({ where: { id: customerId }, data: { crmSyncEnabled: true } });
  }
  return pushOrCreateCustomerToCrm(app, client, customerId);
}

function isRecoverableRecordConflict(error: unknown) {
  if (error instanceof CrmApiError) return [400, 404, 409, 412].includes(error.statusCode);
  return error instanceof CrmSyncError && [400, 404, 409].includes(error.statusCode);
}

function recordErrorCode(error: unknown) {
  if (error instanceof CrmApiError || error instanceof CrmSyncError) return error.message;
  return 'CRM_SYNC_RECORD_CONFLICT';
}

async function pushDirtyContacts(app: FastifyInstance, client: CrmApiClient, stats: SyncStats) {
  const ids = await dirtyRecordIds(app, 'contacts');
  for (const { id } of ids) {
    try {
      await pushOrCreateCustomerToCrm(app, client, id, stats);
    } catch (error) {
      if (isRecoverableRecordConflict(error)) {
        stats.conflicts += 1;
        app.log.warn({ recordId: id, code: recordErrorCode(error) }, 'Contato ignorado durante a sincronizacao com o CRM.');
        continue;
      }
      throw error;
    }
  }
}

async function performSync(app: FastifyInstance): Promise<CrmSyncResult> {
  const startedAt = new Date();
  const companies = newStats();
  const contacts = newStats();
  const client = getClient();
  if (!client) {
    const finishedAt = new Date();
    return { status: 'disabled', startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), companies, contacts };
  }
  let activeResource: CrmResource = 'companies';
  try {
    await syncCompaniesFromCrm(app, client, companies);
    activeResource = 'contacts';
    await syncContactsFromCrm(app, client, contacts);
    activeResource = 'companies';
    await pushDirtyCompanies(app, client, companies);
    activeResource = 'contacts';
    await pushDirtyContacts(app, client, contacts);
    const finishedAt = new Date();
    await saveCheckpoint(app, 'companies', {
      lastAttemptAt: finishedAt,
      lastError: companies.conflicts ? companies.conflicts + ' conflito(s) ao sincronizar empresas.' : null,
      lastStats: companies,
    });
    await saveCheckpoint(app, 'contacts', {
      lastAttemptAt: finishedAt,
      lastError: contacts.conflicts ? contacts.conflicts + ' conflito(s) ao sincronizar contatos.' : null,
      lastStats: contacts,
    });
    return {
      status: companies.conflicts || contacts.conflicts ? 'partial' : 'success',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      companies,
      contacts,
    };
  } catch (error) {
    const finishedAt = new Date();
    const errorMessage = error instanceof Error ? error.message : 'Falha ao sincronizar o CRM.';
    await saveCheckpoint(app, activeResource, {
      lastAttemptAt: finishedAt,
      lastError: errorMessage,
      lastStats: activeResource === 'companies' ? companies : contacts,
    }).catch(() => undefined);
    return {
      status: 'partial',
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      companies,
      contacts,
      error: errorMessage,
    };
  }
}

export async function runCrmSync(app: FastifyInstance) {
  const active = activeRuns.get(app);
  if (active) return active;
  const run = performSync(app);
  activeRuns.set(app, run);
  try {
    return await run;
  } finally {
    activeRuns.delete(app);
  }
}
