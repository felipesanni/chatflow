import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { requirePermission } from '../../lib/auth-guard.js';

const companyListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
  cursor: z.string().uuid().optional(),
});

const companyContactCandidatesQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
});

const companyOptionsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
  cursor: z.string().uuid().optional(),
});

const companyContactsBodySchema = z.object({
  contacts: z.array(z.object({
    customerId: z.string().uuid(),
    isPrimary: z.boolean().default(false),
  })).max(500),
}).refine((value) => new Set(value.contacts.map((item) => item.customerId)).size === value.contacts.length, {
  message: 'A lista nao pode repetir contatos.',
});

const companyBodySchema = z.object({
  name: z.string().trim().min(1).max(240).optional(),
  tradeName: z.string().trim().max(240).nullable().optional(),
  logoUrl: z.string().trim().max(2000).nullable().optional(),
  type: z.string().trim().max(100).nullable().optional(),
  status: z.string().trim().min(1).max(80).optional(),
  blockReason: z.string().trim().max(500).nullable().optional(),
  cnaeCode: z.string().trim().max(20).nullable().optional(),
  cnaeDescription: z.string().trim().max(500).nullable().optional(),
  cnpj: z.string().trim().nullable().optional(),
  phone: z.string().trim().max(80).nullable().optional(),
  email: z.string().trim().email().or(z.literal('')).nullable().optional(),
  website: z.string().trim().max(500).nullable().optional(),
  addressStreet: z.string().trim().max(240).nullable().optional(),
  addressNumber: z.string().trim().max(80).nullable().optional(),
  addressComplement: z.string().trim().max(240).nullable().optional(),
  addressDistrict: z.string().trim().max(160).nullable().optional(),
  addressCity: z.string().trim().max(160).nullable().optional(),
  addressState: z.string().trim().max(80).nullable().optional(),
  addressZipCode: z.string().trim().max(40).nullable().optional(),
  segment: z.string().trim().max(160).nullable().optional(),
  companySize: z.string().trim().max(100).nullable().optional(),
  employeeCount: z.number().int().nonnegative().nullable().optional(),
  crmSyncEnabled: z.boolean().optional(),
});

const createCompanyBodySchema = companyBodySchema.extend({ name: z.string().trim().min(1).max(240) });
const updateCompanyBodySchema = companyBodySchema.refine((value) => Object.keys(value).length > 0, {
  message: 'Informe ao menos um campo para atualizar.',
});

function normalizedCnpj(value: string | null | undefined) {
  const digits = value?.replace(/\D+/g, '') ?? '';
  return digits || null;
}

function digitsOrNull(value: string | null | undefined) {
  const digits = value?.replace(/\D+/g, '') ?? '';
  return digits || null;
}

export const companyRoutes: FastifyPluginAsync = async (app) => {
  app.post('/companies', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.manage');
    if (!access) return;

    const body = createCompanyBodySchema.parse(request.body ?? {});
    const cnpj = normalizedCnpj(body.cnpj);
    if (cnpj && cnpj.length !== 14) return reply.badRequest('CNPJ deve conter 14 digitos.');
    if (cnpj) {
      const existing = await app.prisma.company.findFirst({ where: { cnpj }, select: { id: true } });
      if (existing) return reply.conflict('Ja existe uma empresa com este CNPJ.');
    }

    const phone = body.phone?.trim() || null;
    const email = body.email?.trim() || null;
    const company = await app.prisma.company.create({
      data: {
        id: randomUUID(),
        name: body.name,
        tradeName: body.tradeName?.trim() || null,
        logoUrl: body.logoUrl?.trim() || null,
        type: body.type?.trim() || null,
        status: body.status?.trim() || 'active',
        blockReason: body.blockReason?.trim() || null,
        cnaeCode: body.cnaeCode?.trim() || null,
        cnaeDescription: body.cnaeDescription?.trim() || null,
        cnpj,
        phone,
        phoneNormalized: digitsOrNull(phone),
        email,
        emailNormalized: email?.toLocaleLowerCase('pt-BR') || null,
        website: body.website?.trim() || null,
        addressStreet: body.addressStreet?.trim() || null,
        addressNumber: body.addressNumber?.trim() || null,
        addressComplement: body.addressComplement?.trim() || null,
        addressDistrict: body.addressDistrict?.trim() || null,
        addressCity: body.addressCity?.trim() || null,
        addressState: body.addressState?.trim() || null,
        addressZipCode: body.addressZipCode?.trim() || null,
        segment: body.segment?.trim() || null,
        companySize: body.companySize?.trim() || null,
        employeeCount: body.employeeCount ?? null,
        crmSyncEnabled: body.crmSyncEnabled ?? false,
      },
    });

    return reply.code(201).send({ item: company });
  });

  app.get('/companies', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.view');
    if (!access) return;

    const query = companyListQuerySchema.parse(request.query ?? {});
    const search = query.search?.trim() || null;
    const isCnpjQuery = search !== null && [...search].every((character) =>
      (character >= '0' && character <= '9') || character.trim() === '' || character === '.' || character === '-' || character === '/',
    );
    const searchCnpj = isCnpjQuery
      ? search?.replace(/\D+/g, '') || null
      : null;
    const searchFilters: Prisma.CompanyWhereInput[] = search
      ? [
          { name: { contains: search, mode: 'insensitive' } },
          { tradeName: { contains: search, mode: 'insensitive' } },
        ]
      : [];
    if (searchCnpj) searchFilters.push({ cnpj: { contains: searchCnpj } });
    const companies = await app.prisma.company.findMany({
      where: search ? { OR: searchFilters } : undefined,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      include: { _count: { select: { contactLinks: true } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
    });

    const hasMore = companies.length > query.limit;
    const pageCompanies = hasMore ? companies.slice(0, query.limit) : companies;

    return {
      items: pageCompanies.map((company) => ({
        ...company,
        contactCount: company._count.contactLinks,
        _count: undefined,
      })),
      pagination: {
        limit: query.limit,
        hasMore,
        nextCursor: hasMore ? pageCompanies.at(-1)?.id ?? null : null,
      },
    };
  });

  app.get('/companies/contact-options', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'contacts.view');
    if (!access) return;

    const query = companyOptionsQuerySchema.parse(request.query ?? {});
    const search = query.search?.trim() || null;
    const searchFilters: Prisma.CompanyWhereInput[] = search
      ? [
          { name: { contains: search, mode: 'insensitive' } },
          { tradeName: { contains: search, mode: 'insensitive' } },
        ]
      : [];
    if (search && [...search].every((character) =>
      (character >= '0' && character <= '9') || character.trim() === '' || character === '.' || character === '-' || character === '/',
    )) {
      const cnpj = search.replace(/\D+/g, '');
      if (cnpj) searchFilters.push({ cnpj: { contains: cnpj } });
    }

    const companies = await app.prisma.company.findMany({
      where: search ? { OR: searchFilters } : undefined,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: { id: true, name: true, tradeName: true, cnpj: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
    });
    const hasMore = companies.length > query.limit;
    const items = hasMore ? companies.slice(0, query.limit) : companies;

    return {
      items,
      pagination: {
        limit: query.limit,
        hasMore,
        nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
      },
    };
  });

  app.get('/companies/:companyId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.view');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await app.prisma.company.findUnique({ where: { id: params.companyId } });
    if (!company) return reply.notFound('Empresa nao encontrada.');

    const contactLinks = await app.prisma.companyContact.findMany({
      where: { companyId: company.id },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
            phoneE164: true,
            email: true,
            crmContactId: true,
          },
        },
      },
      orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
    });

    return {
      item: {
        ...company,
        contacts: contactLinks.map((link) => ({
          ...link.customer,
          phone: link.customer.phoneE164,
          isPrimaryCompany: link.isPrimary,
        })),
      },
    };
  });

  app.get('/companies/:companyId/contact-candidates', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.manage');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const query = companyContactCandidatesQuerySchema.parse(request.query ?? {});
    const company = await app.prisma.company.findUnique({ where: { id: params.companyId }, select: { id: true } });
    if (!company) return reply.notFound('Empresa nao encontrada.');

    const search = query.search?.trim() ?? '';
    const digits = search.replace(/\D+/g, '');
    const customers = await app.prisma.customer.findMany({
      where: search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phoneE164: { contains: search } },
              ...(digits && digits !== search ? [{ phoneE164: { contains: digits } }] : []),
            ],
          }
        : undefined,
      select: { id: true, name: true, phoneE164: true, email: true, crmContactId: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: 100,
    });

    return {
      items: customers.map((customer) => ({
        ...customer,
        phone: customer.phoneE164,
      })),
    };
  });

  app.put('/companies/:companyId/contacts', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.manage');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const body = companyContactsBodySchema.parse(request.body ?? {});
    const company = await app.prisma.company.findUnique({ where: { id: params.companyId }, select: { id: true, name: true } });
    if (!company) return reply.notFound('Empresa nao encontrada.');

    const customerIds = body.contacts.map((item) => item.customerId);
    const customers = customerIds.length
      ? await app.prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true } })
      : [];
    if (customers.length !== customerIds.length) return reply.notFound('Um ou mais contatos nao foram encontrados.');

    const incomingByCustomerId = new Map(body.contacts.map((item) => [item.customerId, item]));
    const contactItems = await app.prisma.$transaction(async (transaction) => {
      const previousLinks = await transaction.companyContact.findMany({
        where: { companyId: company.id },
        select: { customerId: true, isPrimary: true },
      });
      await transaction.companyContact.deleteMany({ where: { companyId: company.id } });
      if (body.contacts.length) {
        await transaction.companyContact.createMany({
          data: body.contacts.map((item) => ({
            companyId: company.id,
            customerId: item.customerId,
            isPrimary: item.isPrimary,
          })),
        });
      }

      const newPrimaryIds = body.contacts.filter((item) => item.isPrimary).map((item) => item.customerId);
      if (newPrimaryIds.length) {
        await transaction.companyContact.updateMany({
          where: { customerId: { in: newPrimaryIds }, companyId: { not: company.id }, isPrimary: true },
          data: { isPrimary: false },
        });
        await transaction.customer.updateMany({
          where: { id: { in: newPrimaryIds } },
          data: { companyName: company.name },
        });
      }

      const previousPrimaryIds = previousLinks.filter((link) => link.isPrimary).map((link) => link.customerId);
      const fallbackIds = [...new Set(previousPrimaryIds)].filter((customerId) => !incomingByCustomerId.get(customerId)?.isPrimary);
      for (const customerId of fallbackIds) {
        const fallback = await transaction.companyContact.findFirst({
          where: { customerId },
          include: { company: { select: { name: true } } },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { companyId: 'asc' }],
        });
        if (fallback) {
          if (!fallback.isPrimary) {
            await transaction.companyContact.update({
              where: { companyId_customerId: { companyId: fallback.companyId, customerId } },
              data: { isPrimary: true },
            });
          }
          await transaction.customer.update({ where: { id: customerId }, data: { companyName: fallback.company.name } });
        } else {
          await transaction.customer.update({ where: { id: customerId }, data: { companyName: null } });
        }
      }

      return transaction.companyContact.findMany({
        where: { companyId: company.id },
        include: {
          customer: {
            select: { id: true, name: true, phoneE164: true, email: true, crmContactId: true },
          },
        },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      });
    });

    return {
      items: contactItems.map((link) => ({
        ...link.customer,
        phone: link.customer.phoneE164,
        isPrimaryCompany: link.isPrimary,
      })),
    };
  });

  app.put('/companies/:companyId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.manage');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const body = updateCompanyBodySchema.parse(request.body ?? {});
    const current = await app.prisma.company.findUnique({
      where: { id: params.companyId },
      select: { id: true, crmCompanyId: true, crmSyncEnabled: true },
    });
    if (!current) return reply.notFound('Empresa nao encontrada.');

    const data: Prisma.CompanyUncheckedUpdateInput = {
      crmSyncEnabled: body.crmSyncEnabled ?? current.crmSyncEnabled,
    };
    if (body.name !== undefined) data.name = body.name;
    if (body.tradeName !== undefined) data.tradeName = body.tradeName?.trim() || null;
    if (body.logoUrl !== undefined) data.logoUrl = body.logoUrl?.trim() || null;
    if (body.type !== undefined) data.type = body.type?.trim() || null;
    if (body.status !== undefined) data.status = body.status.trim();
    if (body.blockReason !== undefined) data.blockReason = body.blockReason?.trim() || null;
    if (body.cnaeCode !== undefined) data.cnaeCode = body.cnaeCode?.trim() || null;
    if (body.cnaeDescription !== undefined) data.cnaeDescription = body.cnaeDescription?.trim() || null;
    if (body.cnpj !== undefined) {
      const cnpj = normalizedCnpj(body.cnpj);
      if (cnpj && cnpj.length !== 14) return reply.badRequest('CNPJ deve conter 14 digitos.');
      if (cnpj) {
        const duplicate = await app.prisma.company.findFirst({
          where: { cnpj, id: { not: current.id } },
          select: { id: true },
        });
        if (duplicate) return reply.conflict('Ja existe uma empresa com este CNPJ.');
      }
      data.cnpj = cnpj;
    }
    if (body.phone !== undefined) {
      const phone = body.phone?.trim() || null;
      data.phone = phone;
      data.phoneNormalized = digitsOrNull(phone);
    }
    if (body.email !== undefined) {
      const email = body.email?.trim() || null;
      data.email = email;
      data.emailNormalized = email?.toLocaleLowerCase('pt-BR') || null;
    }
    if (body.website !== undefined) data.website = body.website?.trim() || null;
    if (body.addressStreet !== undefined) data.addressStreet = body.addressStreet?.trim() || null;
    if (body.addressNumber !== undefined) data.addressNumber = body.addressNumber?.trim() || null;
    if (body.addressComplement !== undefined) data.addressComplement = body.addressComplement?.trim() || null;
    if (body.addressDistrict !== undefined) data.addressDistrict = body.addressDistrict?.trim() || null;
    if (body.addressCity !== undefined) data.addressCity = body.addressCity?.trim() || null;
    if (body.addressState !== undefined) data.addressState = body.addressState?.trim() || null;
    if (body.addressZipCode !== undefined) data.addressZipCode = body.addressZipCode?.trim() || null;
    if (body.segment !== undefined) data.segment = body.segment?.trim() || null;
    if (body.companySize !== undefined) data.companySize = body.companySize?.trim() || null;
    if (body.employeeCount !== undefined) data.employeeCount = body.employeeCount;

    const company = await app.prisma.company.update({ where: { id: current.id }, data });
    return { item: company };
  });

  app.delete('/companies/:companyId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'companies.manage');
    if (!access) return;

    const params = z.object({ companyId: z.string().uuid() }).parse(request.params);
    const company = await app.prisma.company.findUnique({
      where: { id: params.companyId },
      select: {
        id: true,
        contactLinks: { select: { customerId: true, isPrimary: true } },
      },
    });
    if (!company) return reply.notFound('Empresa nao encontrada.');

    await app.prisma.$transaction(async (transaction) => {
      await transaction.company.delete({ where: { id: company.id } });
      const previousPrimaryIds = [...new Set(company.contactLinks.filter((link) => link.isPrimary).map((link) => link.customerId))];

      for (const customerId of previousPrimaryIds) {
        const fallback = await transaction.companyContact.findFirst({
          where: { customerId },
          include: { company: { select: { name: true } } },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }, { companyId: 'asc' }],
        });
        if (fallback) {
          if (!fallback.isPrimary) {
            await transaction.companyContact.update({
              where: { companyId_customerId: { companyId: fallback.companyId, customerId } },
              data: { isPrimary: true },
            });
          }
          await transaction.customer.update({ where: { id: customerId }, data: { companyName: fallback.company.name } });
        } else {
          await transaction.customer.update({ where: { id: customerId }, data: { companyName: null } });
        }
      }
    });

    return { message: 'Empresa excluida.' };
  });
};
