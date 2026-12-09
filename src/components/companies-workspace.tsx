"use client";

import * as React from "react";
import { Building2, Check, Link2, MapPin, Pencil, Plus, RefreshCw, Search, Users, X } from "lucide-react";

export type CompanySummary = {
  id: string;
  name: string;
  tradeName: string | null;
  cnpj: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  type: string | null;
  status: string;
  crmCompanyId: string | null;
  crmSyncEnabled: boolean;
  addressCity: string | null;
  addressState: string | null;
  contactCount: number;
};

type CompanyContact = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  crmContactId?: string | null;
  isPrimaryCompany: boolean;
};

type CompanyDetail = Omit<CompanySummary, "contactCount"> & {
  contactCount?: number;
  contacts: CompanyContact[];
};

type CompanyForm = {
  name: string;
  tradeName: string;
  cnpj: string;
  phone: string;
  email: string;
  website: string;
  type: string;
  status: string;
  crmSyncEnabled: boolean;
  addressCity: string;
  addressState: string;
};

type CompaniesWorkspaceProps = {
  companies: CompanySummary[];
  loading: boolean;
  canManage: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  onRefresh: () => void;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  onSaved: (message: string) => void;
  onEditContact: (contactId: string) => void;
};

const emptyForm: CompanyForm = {
  name: "",
  tradeName: "",
  cnpj: "",
  phone: "",
  email: "",
  website: "",
  type: "",
  status: "active",
  crmSyncEnabled: false,
  addressCity: "",
  addressState: "",
};

function companyToForm(company: CompanyDetail): CompanyForm {
  return {
    name: company.name ?? "",
    tradeName: company.tradeName ?? "",
    cnpj: company.cnpj ?? "",
    phone: company.phone ?? "",
    email: company.email ?? "",
    website: company.website ?? "",
    type: company.type ?? "",
    status: company.status ?? "active",
    crmSyncEnabled: Boolean(company.crmSyncEnabled),
    addressCity: company.addressCity ?? "",
    addressState: company.addressState ?? "",
  };
}

function displayLocation(company: Pick<CompanySummary, "addressCity" | "addressState">) {
  return [company.addressCity, company.addressState].filter(Boolean).join(" / ");
}

export function CompaniesWorkspace({
  companies,
  loading,
  canManage,
  search,
  onSearchChange,
  onRefresh,
  request,
  onSaved,
  onEditContact,
}: CompaniesWorkspaceProps) {
  const [selectedCompanyId, setSelectedCompanyId] = React.useState<string | null>(null);
  const [editingCompanyId, setEditingCompanyId] = React.useState<string | null>(null);
  const [detail, setDetail] = React.useState<CompanyDetail | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<CompanyForm>(emptyForm);
  const [saving, setSaving] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!selectedCompanyId && companies.length > 0) {
      setSelectedCompanyId(companies[0]!.id);
    }
  }, [companies, selectedCompanyId]);

  React.useEffect(() => {
    if (!selectedCompanyId) {
      setDetail(null);
      return;
    }

    let current = true;
    setDetailLoading(true);
    setDetailError(null);
    void request<{ item: CompanyDetail }>(`/companies/${selectedCompanyId}`, { method: "GET" })
      .then((payload) => {
        if (current) setDetail(payload.item);
      })
      .catch((error) => {
        if (current) setDetailError(error instanceof Error ? error.message : "Falha ao carregar a empresa.");
      })
      .finally(() => {
        if (current) setDetailLoading(false);
      });

    return () => {
      current = false;
    };
  }, [companies, request, selectedCompanyId]);

  function startCreate() {
    setEditingCompanyId(null);
    setForm(emptyForm);
    setFormError(null);
    setFormOpen(true);
  }

  function startEdit() {
    if (!detail) return;
    setEditingCompanyId(detail.id);
    setForm(companyToForm(detail));
    setFormError(null);
    setFormOpen(true);
  }

  async function saveCompany(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage || !form.name.trim()) return;
    setSaving(true);
    setFormError(null);
    const editingId = editingCompanyId;
    const isEditing = Boolean(editingId);
    try {
      const payload = {
        name: form.name.trim(),
        tradeName: form.tradeName.trim() || null,
        cnpj: form.cnpj.trim() || null,
        // Keep the entered representation intact. The API stores this value and a separate lookup form.
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        website: form.website.trim() || null,
        type: form.type.trim() || null,
        status: form.status,
        crmSyncEnabled: form.crmSyncEnabled,
        addressCity: form.addressCity.trim() || null,
        addressState: form.addressState.trim() || null,
      };
      if (isEditing && editingId) {
        await request(`/companies/${editingId}`, { method: "PUT", body: JSON.stringify(payload) });
      } else {
        const result = await request<{ item: CompanySummary }>("/companies", { method: "POST", body: JSON.stringify(payload) });
        setSelectedCompanyId(result.item.id);
      }
      setFormOpen(false);
      onRefresh();
      onSaved(isEditing ? "Empresa atualizada." : "Empresa cadastrada.");
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Falha ao salvar empresa.");
    } finally {
      setSaving(false);
    }
  }

  const editing = Boolean(editingCompanyId);

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-4 sm:p-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Empresas</h2>
          <p className="mt-1 text-sm text-slate-500">Empresas e seus contatos associados, com vínculo independente do telefone.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex h-10 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            Atualizar
          </button>
          {canManage ? (
            <button
              type="button"
              onClick={startCreate}
              className="inline-flex h-10 items-center gap-2 rounded-xl bg-[#1A1C32] px-4 text-sm font-semibold text-white transition hover:bg-[#292c4c]"
            >
              <Plus className="h-4 w-4" />
              Adicionar empresa
            </button>
          ) : null}
        </div>
      </div>

      <div className="grid min-h-0 flex-1 gap-4 xl:grid-cols-[minmax(280px,0.8fr)_minmax(0,1.4fr)]">
        <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <label className="relative block border-b border-slate-100 p-3">
            <Search className="absolute left-6 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              aria-label="Buscar empresas por nome ou CNPJ"
              value={search}
              onChange={(event) => onSearchChange(event.target.value)}
              placeholder="Buscar empresa ou CNPJ"
              className="h-10 w-full rounded-xl border border-slate-200 bg-slate-50 pl-9 pr-3 text-sm text-slate-800 outline-none transition focus:border-slate-400 focus:bg-white"
            />
          </label>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {loading && companies.length === 0 ? (
              <div className="px-3 py-8 text-center text-sm text-slate-500">Carregando empresas...</div>
            ) : companies.length === 0 ? (
              <div className="px-3 py-10 text-center">
                <Building2 className="mx-auto h-8 w-8 text-slate-300" />
                <p className="mt-3 text-sm font-medium text-slate-700">Nenhuma empresa encontrada</p>
                <p className="mt-1 text-xs text-slate-500">Empresas importadas do CRM aparecerão aqui.</p>
              </div>
            ) : companies.map((company) => {
              const active = selectedCompanyId === company.id;
              return (
                <button
                  type="button"
                  key={company.id}
                  onClick={() => { setFormOpen(false); setSelectedCompanyId(company.id); }}
                  className={`mb-1 w-full rounded-xl px-3 py-3 text-left transition ${active ? "bg-slate-100 ring-1 ring-slate-200" : "hover:bg-slate-50"}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-semibold text-slate-900">{company.tradeName || company.name}</span>
                      {company.tradeName ? <span className="mt-0.5 block truncate text-xs text-slate-500">{company.name}</span> : null}
                    </span>
                    <span className="shrink-0 rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">{company.contactCount} contatos</span>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="truncate">{company.cnpj || displayLocation(company) || "Sem CNPJ ou endereço"}</span>
                    <span className={`shrink-0 ${company.crmSyncEnabled ? "text-emerald-700" : "text-slate-400"}`}>
                      {company.crmCompanyId
                        ? `CRM vinculado · envio ${company.crmSyncEnabled ? "ativo" : "pausado"}`
                        : company.crmSyncEnabled ? "Pronta para enviar" : "Local"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="min-h-0 overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
          {formOpen ? (
            <form onSubmit={saveCompany} className="space-y-5 p-5 sm:p-6">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 className="text-base font-semibold text-slate-900">{editing ? "Editar empresa" : "Nova empresa"}</h3>
                  <p className="mt-1 text-sm text-slate-500">Os dados da empresa ficam separados dos dados de seus contatos.</p>
                </div>
                <button type="button" onClick={() => setFormOpen(false)} aria-label="Fechar formulário" className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <CompanyField label="Razão social *" value={form.name} onChange={(name) => setForm((current) => ({ ...current, name }))} required />
                <CompanyField label="Nome fantasia" value={form.tradeName} onChange={(tradeName) => setForm((current) => ({ ...current, tradeName }))} />
                <CompanyField label="CNPJ" value={form.cnpj} onChange={(cnpj) => setForm((current) => ({ ...current, cnpj }))} placeholder="00.000.000/0000-00" />
                <CompanyField label="Telefone da empresa" value={form.phone} onChange={(phone) => setForm((current) => ({ ...current, phone }))} placeholder="Informe como consta no cadastro" type="tel" />
                <CompanyField label="E-mail" value={form.email} onChange={(email) => setForm((current) => ({ ...current, email }))} type="email" />
                <CompanyField label="Site" value={form.website} onChange={(website) => setForm((current) => ({ ...current, website }))} placeholder="https://" />
                <CompanyField label="Tipo" value={form.type} onChange={(type) => setForm((current) => ({ ...current, type }))} placeholder="Cliente, parceira..." />
                <label className="block text-sm font-medium text-slate-600">
                  Situação
                  <select value={form.status} onChange={(event) => setForm((current) => ({ ...current, status: event.target.value }))} className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-400">
                    <option value="active">Ativa</option>
                    <option value="inactive">Inativa</option>
                    <option value="blocked">Bloqueada</option>
                  </select>
                </label>
                <label className="block text-sm font-medium text-slate-600">
                  Enviar alterações ao CRM
                  <select value={form.crmSyncEnabled ? "yes" : "no"} onChange={(event) => setForm((current) => ({ ...current, crmSyncEnabled: event.target.value === "yes" }))} className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-400">
                    <option value="no">Não sincronizar</option>
                    <option value="yes">Sincronizar automaticamente</option>
                  </select>
                  <span className="mt-1 block text-xs font-normal text-slate-400">Ativado, envia alterações no próximo ciclo automático. Desativado, interrompe o envio; alterações feitas no CRM continuam sendo recebidas.</span>
                </label>
                <CompanyField label="Cidade" value={form.addressCity} onChange={(addressCity) => setForm((current) => ({ ...current, addressCity }))} />
                <CompanyField label="Estado" value={form.addressState} onChange={(addressState) => setForm((current) => ({ ...current, addressState }))} />
              </div>

              {formError ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{formError}</p> : null}
              <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
                <button type="button" onClick={() => setFormOpen(false)} className="h-10 rounded-xl border border-slate-200 px-4 text-sm font-medium text-slate-600 hover:bg-slate-50">Cancelar</button>
                <button type="submit" disabled={saving || !form.name.trim()} className="h-10 rounded-xl bg-[#1A1C32] px-4 text-sm font-semibold text-white transition hover:bg-[#292c4c] disabled:opacity-50">
                  {saving ? "Salvando..." : editing ? "Salvar empresa" : "Cadastrar empresa"}
                </button>
              </div>
            </form>
          ) : detailLoading ? (
            <div className="p-8 text-sm text-slate-500">Carregando empresa...</div>
          ) : detailError ? (
            <div role="alert" className="p-6 text-sm text-rose-700">{detailError}</div>
          ) : detail ? (
            <div className="p-5 sm:p-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600"><Building2 className="h-5 w-5" /></span>
                  <span className="min-w-0">
                    <h3 className="break-words text-lg font-semibold text-slate-900">{detail.tradeName || detail.name}</h3>
                    {detail.tradeName ? <p className="mt-0.5 break-words text-sm text-slate-500">{detail.name}</p> : null}
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                      <span className={`rounded-full px-2.5 py-1 font-medium ${detail.status === "active" ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>{detail.status === "active" ? "Ativa" : detail.status}</span>
                      {detail.crmCompanyId ? <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2.5 py-1 font-medium text-sky-700"><Link2 className="h-3 w-3" /> Vinculada ao CRM</span> : null}
                      <span className={`rounded-full px-2.5 py-1 font-medium ${detail.crmSyncEnabled ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-500"}`}>
                        {detail.crmSyncEnabled ? "Envio automático ativo" : "Envio automático pausado"}
                      </span>
                    </div>
                  </span>
                </div>
                {canManage ? <button type="button" onClick={startEdit} className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-xl border border-slate-200 px-3 text-sm font-medium text-slate-600 hover:bg-slate-50"><Pencil className="h-4 w-4" />Editar</button> : null}
              </div>

              <dl className="mt-6 grid gap-3 rounded-2xl bg-slate-50 p-4 sm:grid-cols-2">
                <CompanyInfo label="CNPJ" value={detail.cnpj} />
                <CompanyInfo label="Telefone" value={detail.phone} />
                <CompanyInfo label="E-mail" value={detail.email} />
                <CompanyInfo label="Site" value={detail.website} />
                <CompanyInfo label="Tipo" value={detail.type} />
                <div className="text-sm"><dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Localização</dt><dd className="mt-1 inline-flex items-center gap-1.5 text-slate-700"><MapPin className="h-3.5 w-3.5 text-slate-400" />{displayLocation(detail) || "Não informado"}</dd></div>
              </dl>

              <div className="mt-7">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">Contatos associados</h4>
                    <p className="mt-1 text-xs text-slate-500">Um contato pode aparecer em várias empresas.</p>
                  </div>
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">{detail.contacts.length}</span>
                </div>
                {detail.contacts.length ? (
                  <div className="mt-3 divide-y divide-slate-100 rounded-2xl border border-slate-200">
                    {detail.contacts.map((contact) => (
                      <div key={contact.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-slate-800">{contact.name}</span>
                            {contact.isPrimaryCompany ? <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700"><Check className="h-3 w-3" />Principal</span> : null}
                          </div>
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500">
                            {contact.phone ? <span>{contact.phone}</span> : null}
                            {contact.email ? <span className="truncate">{contact.email}</span> : null}
                          </div>
                        </div>
                        {canManage ? <button type="button" onClick={() => onEditContact(contact.id)} className="shrink-0 text-left text-xs font-semibold text-slate-600 hover:text-slate-900">Editar contato</button> : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="mt-3 rounded-2xl border border-dashed border-slate-200 px-4 py-8 text-center">
                    <Users className="mx-auto h-6 w-6 text-slate-300" />
                    <p className="mt-2 text-sm text-slate-600">Ainda não há contatos vinculados.</p>
                    <p className="mt-1 text-xs text-slate-400">Associe contatos pela edição do cadastro do contato.</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="flex h-full min-h-[320px] flex-col items-center justify-center p-8 text-center">
              <Building2 className="h-9 w-9 text-slate-300" />
              <p className="mt-3 text-sm font-medium text-slate-700">Selecione uma empresa</p>
              <p className="mt-1 max-w-sm text-xs text-slate-500">Veja os dados cadastrais e todos os contatos relacionados a ela.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function CompanyField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  required = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  required?: boolean;
}) {
  return (
    <label className="block text-sm font-medium text-slate-600">
      {label}
      <input
        type={type}
        value={value}
        required={required}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="mt-1.5 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-slate-400"
      />
    </label>
  );
}

function CompanyInfo({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="min-w-0 text-sm">
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">{label}</dt>
      <dd className="mt-1 truncate text-slate-700">{value || "Não informado"}</dd>
    </div>
  );
}
