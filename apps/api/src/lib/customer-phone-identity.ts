type CustomerPhoneOptions = {
  preferredCustomerId?: string | null;
  expectedCrmContactId?: string | null;
};

type CustomerPhoneResult = {
  customer: any | null;
  conflict: boolean;
  mergedCount: number;
  created?: boolean;
};

export class CustomerPhoneIdentityConflictError extends Error {
  constructor() {
    super('Este telefone corresponde a mais de um contato ligado ao CRM. Resolva o vínculo antes de iniciar o atendimento.');
    this.name = 'CustomerPhoneIdentityConflictError';
  }
}

export function normalizePhoneNumber(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;

  const digits = String(value).replace(/\D+/g, '');
  if (!digits) return null;

  // ChatFlow serves Brazil. Store local numbers in one format, including country code 55.
  if (digits.length === 10 || digits.length === 11) return '55' + digits;
  return digits;
}

export function phoneNumberLookupCandidates(value: unknown): string[] {
  const digits = typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\D+/g, '')
    : '';
  const normalized = normalizePhoneNumber(value);
  if (!normalized) return [];

  const candidates = new Set([normalized, digits]);
  if (normalized.startsWith('55') && (normalized.length === 12 || normalized.length === 13)) {
    candidates.add(normalized.slice(2));
  }

  return [...candidates].filter(Boolean);
}

function latestDate(values: Array<Date | null | undefined>) {
  return values
    .filter((value): value is Date => value instanceof Date)
    .sort((left, right) => right.getTime() - left.getTime())[0] ?? null;
}

function oldestDate(values: Array<Date | null | undefined>) {
  return values
    .filter((value): value is Date => value instanceof Date)
    .sort((left, right) => left.getTime() - right.getTime())[0] ?? new Date();
}

function usefulName(customer: any) {
  const name = typeof customer.name === 'string' ? customer.name.trim() : '';
  if (!name || name === '-' || name === '...') return false;
  return normalizePhoneNumber(name) !== normalizePhoneNumber(customer.phoneE164);
}

function chooseCustomer(customers: any[], preferredCustomerId?: string | null) {
  if (preferredCustomerId) {
    const preferred = customers.find((customer) => customer.id === preferredCustomerId);
    if (preferred) return preferred;
  }

  return [...customers].sort((left, right) => {
    const score = (customer: any) => Number(Boolean(customer.crmContactId)) * 100
      + Number(Boolean(customer.isNameManuallySet)) * 50
      + Number(Boolean(customer.companyLinks?.length)) * 20
      + Number(Boolean(customer.email)) * 10
      + Number(Boolean(customer.avatarUrl)) * 5
      + Number(usefulName(customer));
    const scoreDiff = score(right) - score(left);
    if (scoreDiff !== 0) return scoreDiff;
    return new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime();
  })[0]!;
}

async function reconcileWithinTransaction(
  prisma: any,
  phoneE164: string,
  options: CustomerPhoneOptions = {},
): Promise<CustomerPhoneResult> {
  if (typeof prisma.$queryRawUnsafe === 'function') {
    // Return a boolean scalar; Prisma cannot deserialize the advisory lock's void result.
    await prisma.$queryRawUnsafe(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2)) IS NULL AS acquired',
      'customer-phone',
      phoneE164,
    );
  }

  const candidates = phoneNumberLookupCandidates(phoneE164);
  const include = { companyLinks: { include: { company: { select: { name: true } } } } };
  const customers = await prisma.customer.findMany({
    where: { phoneE164: { in: candidates } },
    include,
  });

  if (options.preferredCustomerId && !customers.some((customer: any) => customer.id === options.preferredCustomerId)) {
    const preferred = await prisma.customer.findUnique({
      where: { id: options.preferredCustomerId },
      include,
    });
    if (preferred) customers.push(preferred);
  }

  if (customers.length === 0) {
    return { customer: null, conflict: false, mergedCount: 0 };
  }

  const crmContactIds = [...new Set(customers
    .map((customer: any) => customer.crmContactId)
    .filter((id: unknown): id is string => typeof id === 'string' && Boolean(id)))];
  if (crmContactIds.length > 1
    || (options.expectedCrmContactId && crmContactIds.some((id) => id !== options.expectedCrmContactId))) {
    return { customer: null, conflict: true, mergedCount: 0 };
  }

  const survivor = chooseCustomer(customers, options.preferredCustomerId);
  const duplicateCustomers = customers.filter((customer: any) => customer.id !== survivor.id);
  const customerIds = customers.map((customer: any) => customer.id);
  const canonicalPhone = normalizePhoneNumber(phoneE164)!;

  if (duplicateCustomers.length === 0) {
    if (survivor.phoneE164 !== canonicalPhone) {
      const customer = await prisma.customer.update({
        where: { id: survivor.id },
        data: { phoneE164: canonicalPhone },
      });
      return { customer, conflict: false, mergedCount: 0 };
    }
    return { customer: survivor, conflict: false, mergedCount: 0 };
  }

  const manualName = [...customers]
    .filter((customer: any) => customer.isNameManuallySet && usefulName(customer))
    .sort((left: any, right: any) => new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())[0];
  const crmCustomer = customers.find((customer: any) => customer.crmContactId);
  const namedCustomer = (crmCustomer && usefulName(crmCustomer) ? crmCustomer : null)
    ?? manualName
    ?? [...customers].filter(usefulName).sort((left: any, right: any) =>
      new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime())[0]
    ?? survivor;
  const mergedName = namedCustomer.name;
  const mergedAvatar = survivor.avatarUrl ?? customers.find((customer: any) => customer.avatarUrl)?.avatarUrl ?? null;
  const mergedEmail = crmCustomer?.email
    ?? survivor.email
    ?? customers.find((customer: any) => customer.email)?.email
    ?? null;
  const notes = [...new Set(customers
    .map((customer: any) => typeof customer.notes === 'string' ? customer.notes.trim() : '')
    .filter(Boolean))];
  const allLinks = customers.flatMap((customer: any) => customer.companyLinks ?? []);
  const linksByCompany = new Map<string, any>();
  for (const link of allLinks) {
    const current = linksByCompany.get(link.companyId);
    if (!current) {
      linksByCompany.set(link.companyId, link);
      continue;
    }
    linksByCompany.set(link.companyId, {
      ...current,
      isPrimary: current.isPrimary || link.isPrimary,
      createdAt: oldestDate([current.createdAt, link.createdAt]),
      updatedAt: latestDate([current.updatedAt, link.updatedAt]) ?? current.updatedAt,
    });
  }
  const mergedLinks = [...linksByCompany.values()];
  const primaryLink = mergedLinks.find((link) => link.customerId === survivor.id && link.isPrimary)
    ?? mergedLinks.find((link) => link.isPrimary)
    ?? null;
  const primaryCompanyId = primaryLink?.companyId ?? null;
  const primaryCompanyName = primaryLink?.company?.name ?? null;
  const excludedCustomer = [...customers]
    .filter((customer: any) => customer.dashboardExcludedAt)
    .sort((left: any, right: any) => new Date(right.dashboardExcludedAt).getTime() - new Date(left.dashboardExcludedAt).getTime())[0];
  const now = new Date();

  const ticketPlaceholders = customerIds.map((_: string, index: number) => '$' + (index + 4) + '::uuid').join(', ');
  await prisma.$executeRawUnsafe(
    'UPDATE tickets SET customer_id = $1::uuid, customer_name_snapshot = $2, '
      + 'customer_avatar_url = CASE WHEN $3::text IS NULL THEN customer_avatar_url ELSE $3 END '
      + 'WHERE customer_id IN (' + ticketPlaceholders + ')',
    survivor.id,
    mergedName,
    mergedAvatar,
    ...customerIds,
  );

  await prisma.companyContact.deleteMany({ where: { customerId: { in: customerIds } } });
  if (mergedLinks.length > 0) {
    await prisma.companyContact.createMany({
      data: mergedLinks.map((link) => ({
        companyId: link.companyId,
        customerId: survivor.id,
        isPrimary: Boolean(primaryCompanyId && link.companyId === primaryCompanyId),
        createdAt: link.createdAt,
        updatedAt: now,
      })),
    });
  }

  await prisma.customer.deleteMany({ where: { id: { in: duplicateCustomers.map((customer: any) => customer.id) } } });
  const customer = await prisma.customer.update({
    where: { id: survivor.id },
    data: {
      crmContactId: crmCustomer?.crmContactId ?? survivor.crmContactId,
      name: mergedName,
      phoneE164: canonicalPhone,
      avatarUrl: mergedAvatar,
      email: mergedEmail,
      companyName: primaryCompanyName
        ?? crmCustomer?.companyName
        ?? survivor.companyName
        ?? customers.find((item: any) => item.companyName)?.companyName
        ?? null,
      notes: notes.length > 0 ? notes.join('\n\n') : null,
      isFinancialContact: customers.some((item: any) => item.isFinancialContact),
      isNameManuallySet: customers.some((item: any) => item.isNameManuallySet),
      dashboardExcludedAt: excludedCustomer?.dashboardExcludedAt ?? null,
      dashboardExcludedByUserId: excludedCustomer?.dashboardExcludedByUserId ?? null,
      crmUpdatedAt: latestDate(customers.map((item: any) => item.crmUpdatedAt)),
      crmSyncedAt: latestDate(customers.map((item: any) => item.crmSyncedAt)),
      crmSyncEnabled: customers.some((item: any) => item.crmSyncEnabled),
      createdAt: oldestDate(customers.map((item: any) => item.createdAt)),
      updatedAt: now,
    },
    include,
  });

  return { customer, conflict: false, mergedCount: duplicateCustomers.length };
}

export async function reconcileCustomerPhone(
  prisma: any,
  value: unknown,
  options: CustomerPhoneOptions = {},
): Promise<CustomerPhoneResult> {
  const phoneE164 = normalizePhoneNumber(value);
  if (!phoneE164) return { customer: null, conflict: false, mergedCount: 0 };

  return typeof prisma.$transaction === 'function'
    ? prisma.$transaction((transaction: any) => reconcileWithinTransaction(transaction, phoneE164, options))
    : reconcileWithinTransaction(prisma, phoneE164, options);
}

export async function resolveCustomerByPhone(
  prisma: any,
  value: unknown,
  options: CustomerPhoneOptions & {
    createData: Record<string, unknown>;
    updateExisting?: (transaction: any, customer: any) => Promise<any>;
  },
): Promise<CustomerPhoneResult> {
  const phoneE164 = normalizePhoneNumber(value);
  const run = async (transaction: any): Promise<CustomerPhoneResult> => {
    const identity = phoneE164
      ? await reconcileWithinTransaction(transaction, phoneE164, options)
      : { customer: null, conflict: false, mergedCount: 0 };
    if (identity.conflict) return identity;
    if (identity.customer) {
      const customer = options.updateExisting
        ? await options.updateExisting(transaction, identity.customer)
        : identity.customer;
      return { ...identity, customer, created: false };
    }

    const customer = await transaction.customer.create({
      data: { ...options.createData, phoneE164 },
    });
    return { ...identity, customer, created: true };
  };

  return typeof prisma.$transaction === 'function' ? prisma.$transaction(run) : run(prisma);
}

export async function reconcileAllCustomerPhones(prisma: any) {
  const customers = await prisma.customer.findMany({
    where: { phoneE164: { not: null } },
    select: { id: true, phoneE164: true },
  });
  const customerPhones = new Map<string, string[]>();
  for (const customer of customers) {
    const canonicalPhone = normalizePhoneNumber(customer.phoneE164);
    if (!canonicalPhone) continue;
    const group = customerPhones.get(canonicalPhone) ?? [];
    group.push(customer.phoneE164);
    customerPhones.set(canonicalPhone, group);
  }
  const phones = [...customerPhones]
    .filter(([canonicalPhone, values]) => values.length > 1 || values.some((value) => value !== canonicalPhone))
    .map(([canonicalPhone]) => canonicalPhone);
  let merged = 0;
  let conflicts = 0;
  let failed = 0;

  for (const phone of phones) {
    try {
      const result = await reconcileCustomerPhone(prisma, phone);
      merged += result.mergedCount;
      if (result.conflict) conflicts += 1;
    } catch {
      failed += 1;
    }
  }

  const ticketsLinked = await prisma.$executeRawUnsafe(
    "WITH customer_phones AS ("
      + "SELECT id, name, avatar_url, CASE WHEN length(digits) IN (10, 11) THEN '55' || digits ELSE digits END AS canonical_phone "
      + "FROM customers CROSS JOIN LATERAL (SELECT regexp_replace(phone_e164, '[^0-9]+', '', 'g') AS digits) parsed "
      + "WHERE phone_e164 IS NOT NULL AND digits <> ''"
      + "), unique_customer_phones AS ("
      + "SELECT canonical_phone, (array_agg(id))[1] AS customer_id FROM customer_phones "
      + "GROUP BY canonical_phone HAVING count(*) = 1"
      + "), unlinked_tickets AS ("
      + "SELECT id, CASE WHEN length(digits) IN (10, 11) THEN '55' || digits ELSE digits END AS canonical_phone "
      + "FROM tickets CROSS JOIN LATERAL (SELECT regexp_replace(COALESCE(NULLIF(external_contact_id, ''), external_chat_id), '[^0-9]+', '', 'g') AS digits) parsed "
      + "WHERE customer_id IS NULL AND is_group = FALSE AND digits <> ''"
      + ") UPDATE tickets AS ticket SET customer_id = customer.id, customer_name_snapshot = customer.name, "
      + "customer_avatar_url = CASE WHEN customer.avatar_url IS NULL THEN ticket.customer_avatar_url ELSE customer.avatar_url END "
      + "FROM unlinked_tickets AS unlinked JOIN unique_customer_phones AS matched ON matched.canonical_phone = unlinked.canonical_phone "
      + "JOIN customers AS customer ON customer.id = matched.customer_id "
      + "WHERE ticket.id = unlinked.id AND ticket.customer_id IS NULL",
  );

  return { phoneGroups: phones.length, merged, conflicts, failed, ticketsLinked };
}
