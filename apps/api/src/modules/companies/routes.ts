import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { requirePermission } from '../../lib/auth-guard.js';

const companyListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().positive().max(500).default(200),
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
    const access = await requirePermission(app, request, reply, 'contacts.manage');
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
    const access = await requirePermission(app, request, reply, 'contacts.view');
    if (!access) return;

    const query = companyListQuerySchema.parse(request.query ?? {});
    const search = query.search?.trim() || null;
    const companies = await app.prisma.company.findMany({
      where: search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { tradeName: { contains: search, mode: 'insensitive' } },
              { cnpj: { contains: search.replace(/\D+/g, '') } },
            ],
          }
        : undefined,
      include: { _count: { select: { contactLinks: true } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: query.limit,
    });

    return {
      items: companies.map((company) => ({
        ...company,
        contactCount: company._count.contactLinks,
        _count: undefined,
      })),
    };
  });

  app.get('/companies/:companyId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'contacts.view');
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

  app.put('/companies/:companyId', async (request, reply) => {
    const access = await requirePermission(app, request, reply, 'contacts.manage');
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
};
