"use client";

import * as React from "react";
import { Building2, Check, Link2, MapPin, Pencil, Plus, RefreshCw, Search, Trash2, Users, X } from "lucide-react";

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

export type CompanyContactOption = Pick<CompanySummary, "id" | "name" | "tradeName" | "cnpj">;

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
  cnaeCode: string | null;
  cnaeDescription: string | null;
  addressStreet: string | null;
  addressNumber: string | null;
  addressComplement: string | null;
  addressDistrict: string | null;
  addressZipCode: string | null;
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
  cnaeCode: string;
  cnaeDescription: string;
  crmSyncEnabled: boolean;
  addressStreet: string;
  addressNumber: string;
  addressComplement: string;
  addressDistrict: string;
  addressCity: string;
  addressState: string;
  addressZipCode: string;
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
  onDeleteCompany: (companyId: string, companyName: string, crmLinked: boolean) => Promise<boolean>;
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
  cnaeCode: "",
  cnaeDescription: "",
  crmSyncEnabled: false,
  addressStreet: "",
  addressNumber: "",
  addressComplement: "",
  addressDistrict: "",
  addressCity: "",
  addressState: "",
  addressZipCode: "",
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
    cnaeCode: company.cnaeCode ?? "",
    cnaeDescription: company.cnaeDescription ?? "",
    crmSyncEnabled: Boolean(company.crmSyncEnabled),
    addressStreet: company.addressStreet ?? "",
    addressNumber: company.addressNumber ?? "",
    addressComplement: company.addressComplement ?? "",
    addressDistrict: company.addressDistrict ?? "",
    addressCity: company.addressCity ?? "",
    addressState: company.addressState ?? "",
    addressZipCode: company.addressZipCode ?? "",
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
  onDeleteCompany,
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
  const [companyDeleteLoading, setCompanyDeleteLoading] = React.useState(false);
  const [contactPickerOpen, setContactPickerOpen] = React.useState(false);
  const [contactSearch, setContactSearch] = React.useState("");
  const [contactCandidates, setContactCandidates] = React.useState<CompanyContact[]>([]);
  const [contactDraft, setContactDraft] = React.useState<CompanyContact[]>([]);
  const [contactCandidatesLoading, setContactCandidatesLoading] = React.useState(false);
  const [contactPickerSaving, setContactPickerSaving] = React.useState(false);
  const [contactPickerError, setContactPickerError] = React.useState<string | null>(null);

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

  React.useEffect(() => {
    if (!contactPickerOpen || !selectedCompanyId) return;

    let current = true;
    const timeoutId = window.setTimeout(() => {
      setContactCandidatesLoading(true);
      setContactPickerError(null);
      const query = new URLSearchParams({ search: contactSearch });
      void request<{ items: CompanyContact[] }>(`/companies/${selectedCompanyId}/contact-candidates?${query.toString()}`, { method: "GET" })
        .then((payload) => {
          if (current) setContactCandidates(payload.items);
        })
        .catch((error) => {
          if (current) setContactPickerError(error instanceof Error ? error.message : "Falha ao buscar contatos.");
        })
        .finally(() => {
          if (current) setContactCandidatesLoading(false);
        });
    }, 180);

    return () => {
      current = false;
      window.clearTimeout(timeoutId);
    };
  }, [contactPickerOpen, contactSearch, request, selectedCompanyId]);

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
        cnaeCode: form.cnaeCode.trim() || null,
        cnaeDescription: form.cnaeDescription.trim() || null,
        crmSyncEnabled: form.crmSyncEnabled,
        addressStreet: form.addressStreet.trim() || null,
        addressNumber: form.addressNumber.trim() || null,
        addressComplement: form.addressComplement.trim() || null,
        addressDistrict: form.addressDistrict.trim() || null,
        addressCity: form.addressCity.trim() || null,
        addressState: form.addressState.trim() || null,
        addressZipCode: form.addressZipCode.trim() || null,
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

  function openContactPicker() {
    if (!detail) return;
    setContactDraft(detail.contacts);
    setContactSearch("");
    setContactPickerError(null);
    setContactPickerOpen(true);
  }

  function toggleContactCandidate(candidate: CompanyContact) {
    setContactDraft((current) => current.some((contact) => contact.id === candidate.id)
      ? current.filter((contact) => contact.id !== candidate.id)
      : [...current, { ...candidate, isPrimaryCompany: false }]);
  }

  function togglePrimaryCompany(contactId: string) {
    setContactDraft((current) => current.map((contact) => contact.id === contactId
      ? { ...contact, isPrimaryCompany: !contact.isPrimaryCompany }
      : contact));
  }

  async function saveCompanyContacts() {
    if (!canManage || !detail) return;
    setContactPickerSaving(true);
    setContactPickerError(null);
    try {
      const payload = await request<{ items: CompanyContact[] }>(`/companies/${detail.id}/contacts`, {
        method: "PUT",
        body: JSON.stringify({
          contacts: contactDraft.map((contact) => ({ customerId: contact.id, isPrimary: contact.isPrimaryCompany })),
        }),
      });
      setDetail((current) => current ? { ...current, contacts: payload.items } : current);
      setContactPickerOpen(false);
      onRefresh();
      onSaved("Contatos da empresa atualizados.");
    } catch (error) {
      setContactPickerError(error instanceof Error ? error.message : "Falha ao atualizar os contatos da empresa.");
    } finally {
      setContactPickerSaving(false);
    }
  }

  async function deleteSelectedCompany() {
    if (!canManage || !detail || companyDeleteLoading) return;
    setCompanyDeleteLoading(true);
    try {
      const deleted = await onDeleteCompany(detail.id, detail.tradeName || detail.name, Boolean(detail.crmCompanyId));
      if (deleted) {
        setSelectedCompanyId(null);
        setDetail(null);
        setFormOpen(false);
      }
    } finally {
      setCompanyDeleteLoading(false);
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
                <div className="sm:col-span-2 border-t border-slate-100 pt-4">
                  <h4 className="text-sm font-semibold text-slate-800">Atividade econômica</h4>
                </div>
                <CompanyField label="Código CNAE" value={form.cnaeCode} onChange={(cnaeCode) => setForm((current) => ({ ...current, cnaeCode }))} />
                <CompanyField label="Descrição CNAE" value={form.cnaeDescription} onChange={(cnaeDescription) => setForm((current) => ({ ...current, cnaeDescription }))} />
                <div className="sm:col-span-2 border-t border-slate-100 pt-4">
                  <h4 className="text-sm font-semibold text-slate-800">Endereço</h4>
                </div>
                <div className="sm:col-span-2">
                  <CompanyField label="Logradouro" value={form.addressStreet} onChange={(addressStreet) => setForm((current) => ({ ...current, addressStreet }))} />
                </div>
                <CompanyField label="Número" value={form.addressNumber} onChange={(addressNumber) => setForm((current) => ({ ...current, addressNumber }))} />
                <CompanyField label="Complemento" value={form.addressComplement} onChange={(addressComplement) => setForm((current) => ({ ...current, addressComplement }))} />
                <CompanyField label="Bairro" value={form.addressDistrict} onChange={(addressDistrict) => setForm((current) => ({ ...current, addressDistrict }))} />
                <CompanyField label="Cidade" value={form.addressCity} onChange={(addressCity) => setForm((current) => ({ ...current, addressCity }))} />
                <CompanyField label="Estado" value={form.addressState} onChange={(addressState) => setForm((current) => ({ ...current, addressState }))} />
                <CompanyField label="CEP" value={form.addressZipCode} onChange={(addressZipCode) => setForm((current) => ({ ...current, addressZipCode }))} />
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
                {canManage ? (
                  <div className="flex shrink-0 items-center gap-2">
                    <button type="button" onClick={() => void deleteSelectedCompany()} disabled={companyDeleteLoading} className="inline-flex h-9 items-center justify-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 text-sm font-medium text-rose-700 transition hover:bg-rose-100 disabled:opacity-50"><Trash2 className="h-4 w-4" />{companyDeleteLoading ? "Excluindo..." : "Excluir"}</button>
                    <button type="button" onClick={startEdit} className="inline-flex h-9 items-center justify-center gap-2 rounded-xl border border-slate-200 px-3 text-sm font-medium text-slate-600 hover:bg-slate-50"><Pencil className="h-4 w-4" />Editar</button>
                  </div>
                ) : null}
              </div>

              <dl className="mt-6 grid gap-3 rounded-2xl bg-slate-50 p-4 sm:grid-cols-2">
                <CompanyInfo label="CNPJ" value={detail.cnpj} />
                <CompanyInfo label="Telefone" value={detail.phone} />
                <CompanyInfo label="E-mail" value={detail.email} />
                <CompanyInfo label="Site" value={detail.website} />
                <CompanyInfo label="Tipo" value={detail.type} />
                <div className="text-sm"><dt className="text-xs font-medium uppercase tracking-wide text-slate-400">Localização</dt><dd className="mt-1 inline-flex items-center gap-1.5 text-slate-700"><MapPin className="h-3.5 w-3.5 text-slate-400" />{displayLocation(detail) || "Não informado"}</dd></div>
              </dl>

              <div className="mt-5">
                <h4 className="mb-3 text-sm font-semibold text-slate-900">Atividade econômica</h4>
                <dl className="grid gap-3 rounded-2xl bg-slate-50 p-4 sm:grid-cols-2">
                  <CompanyInfo label="Código CNAE" value={detail.cnaeCode} />
                  <CompanyInfo label="Descrição CNAE" value={detail.cnaeDescription} />
                </dl>
              </div>

              <div className="mt-5">
                <h4 className="mb-3 text-sm font-semibold text-slate-900">Endereço</h4>
                <dl className="grid gap-3 rounded-2xl bg-slate-50 p-4 sm:grid-cols-2">
                  <CompanyInfo label="Logradouro" value={detail.addressStreet} />
                  <CompanyInfo label="Número" value={detail.addressNumber} />
                  <CompanyInfo label="Complemento" value={detail.addressComplement} />
                  <CompanyInfo label="Bairro" value={detail.addressDistrict} />
                  <CompanyInfo label="Cidade" value={detail.addressCity} />
                  <CompanyInfo label="Estado (UF)" value={detail.addressState} />
                  <CompanyInfo label="CEP" value={detail.addressZipCode} />
                </dl>
              </div>

              <div className="mt-7">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-semibold text-slate-900">Contatos associados</h4>
                    <p className="mt-1 text-xs text-slate-500">Um contato pode aparecer em várias empresas.</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {canManage ? <button type="button" onClick={openContactPicker} className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-600 transition hover:bg-slate-50 hover:text-slate-900"><Plus className="h-3.5 w-3.5" />Associar contatos</button> : null}
                    <span className="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">{detail.contacts.length}</span>
                  </div>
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
                    <p className="mt-1 text-xs text-slate-400">Use “Associar contatos” para escolher contatos existentes.</p>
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

      {contactPickerOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-3 sm:p-6" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !contactPickerSaving) setContactPickerOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="company-contact-picker-title" className="flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
            <header className="flex items-start justify-between gap-4 border-b border-slate-100 px-5 py-4 sm:px-6">
              <div>
                <h3 id="company-contact-picker-title" className="text-lg font-semibold text-slate-900">Associar contatos</h3>
                <p className="mt-1 text-sm text-slate-500">Escolha contatos existentes para vincular a {detail?.tradeName || detail?.name}.</p>
              </div>
              <button type="button" aria-label="Fechar seleção de contatos" disabled={contactPickerSaving} onClick={() => setContactPickerOpen(false)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"><X className="h-4 w-4" /></button>
            </header>

            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 sm:p-6">
              <label className="relative block">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input autoFocus value={contactSearch} onChange={(event) => setContactSearch(event.target.value)} placeholder="Buscar contato por nome, telefone ou e-mail" className="h-11 w-full rounded-xl border border-slate-200 bg-white pl-10 pr-3 text-sm text-slate-800 outline-none transition focus:border-slate-400" />
              </label>

              <div>
                <h4 className="mb-2 text-sm font-semibold text-slate-800">Contatos encontrados</h4>
                <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200">
                  {contactCandidatesLoading ? (
                    <p className="px-4 py-6 text-center text-sm text-slate-500">Buscando contatos...</p>
                  ) : contactCandidates.length ? contactCandidates.map((candidate) => {
                    const selected = contactDraft.some((contact) => contact.id === candidate.id);
                    return (
                      <label key={candidate.id} className="flex cursor-pointer items-center gap-3 border-b border-slate-100 px-4 py-3 last:border-b-0 hover:bg-slate-50">
                        <input type="checkbox" checked={selected} onChange={() => toggleContactCandidate(candidate)} className="h-4 w-4 rounded border-slate-300 accent-slate-800" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-slate-800">{candidate.name}</span>
                          <span className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-slate-500">
                            {candidate.phone ? <span>{candidate.phone}</span> : null}
                            {candidate.email ? <span className="truncate">{candidate.email}</span> : null}
                          </span>
                        </span>
                        {selected ? <Check className="h-4 w-4 shrink-0 text-emerald-600" /> : null}
                      </label>
                    );
                  }) : (
                    <p className="px-4 py-6 text-center text-sm text-slate-500">Nenhum contato encontrado.</p>
                  )}
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h4 className="text-sm font-semibold text-slate-800">Selecionados</h4>
                  <span className="text-xs text-slate-500">{contactDraft.length} contato(s)</span>
                </div>
                {contactDraft.length ? (
                  <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
                    {contactDraft.map((contact) => (
                      <div key={contact.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-slate-800">{contact.name}</span>
                          <span className="mt-0.5 block truncate text-xs text-slate-500">{contact.phone || contact.email || "Sem telefone ou e-mail"}</span>
                        </span>
                        <label className="inline-flex items-center gap-2 text-xs text-slate-600">
                          <input type="checkbox" checked={contact.isPrimaryCompany} onChange={() => togglePrimaryCompany(contact.id)} className="h-4 w-4 rounded border-slate-300 accent-slate-800" />
                          Empresa principal
                        </label>
                        <button type="button" onClick={() => setContactDraft((current) => current.filter((item) => item.id !== contact.id))} aria-label={`Remover ${contact.name}`} className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"><X className="h-4 w-4" /></button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="rounded-xl border border-dashed border-slate-200 px-4 py-5 text-center text-sm text-slate-500">Nenhum contato selecionado.</p>
                )}
                <p className="mt-2 text-xs text-slate-400">“Empresa principal” atualiza a empresa principal no cadastro do contato. Um contato ainda pode estar associado a outras empresas.</p>
              </div>

              {contactPickerError ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{contactPickerError}</p> : null}
            </div>

            <footer className="flex justify-end gap-2 border-t border-slate-100 px-5 py-4 sm:px-6">
              <button type="button" disabled={contactPickerSaving} onClick={() => setContactPickerOpen(false)} className="h-10 rounded-xl border border-slate-200 px-4 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50">Cancelar</button>
              <button type="button" disabled={contactPickerSaving} onClick={() => void saveCompanyContacts()} className="h-10 rounded-xl bg-[#1A1C32] px-4 text-sm font-semibold text-white transition hover:bg-[#292c4c] disabled:opacity-50">{contactPickerSaving ? "Salvando..." : "Salvar associações"}</button>
            </footer>
          </section>
        </div>
      ) : null}
    </div>
  );
}

export function CompanyCreateDialog({
  request,
  onClose,
  onCreated,
}: {
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  onClose: () => void;
  onCreated: (company: CompanyContactOption) => void;
}) {
  const [form, setForm] = React.useState<CompanyForm>(emptyForm);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form.name.trim()) return;

    setSaving(true);
    setError(null);
    try {
      const payload = {
        name: form.name.trim(),
        tradeName: form.tradeName.trim() || null,
        cnpj: form.cnpj.trim() || null,
        phone: form.phone.trim() || null,
        email: form.email.trim() || null,
        website: form.website.trim() || null,
        type: form.type.trim() || null,
        status: form.status,
        cnaeCode: form.cnaeCode.trim() || null,
        cnaeDescription: form.cnaeDescription.trim() || null,
        crmSyncEnabled: form.crmSyncEnabled,
        addressStreet: form.addressStreet.trim() || null,
        addressNumber: form.addressNumber.trim() || null,
        addressComplement: form.addressComplement.trim() || null,
        addressDistrict: form.addressDistrict.trim() || null,
        addressCity: form.addressCity.trim() || null,
        addressState: form.addressState.trim() || null,
        addressZipCode: form.addressZipCode.trim() || null,
      };
      const result = await request<{ item: CompanyContactOption }>("/companies", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      onCreated(result.item);
      onClose();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Falha ao cadastrar empresa.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-slate-950/55 px-3 py-4 backdrop-blur-[2px] sm:px-6 sm:py-8">
      <section role="dialog" aria-modal="true" aria-labelledby="contact-company-create-title" className="my-auto flex max-h-[calc(100dvh-2rem)] w-full max-w-3xl flex-col overflow-hidden rounded-[28px] border border-slate-200 bg-white shadow-[0_32px_80px_rgba(15,23,42,0.28)] sm:max-h-[calc(100dvh-4rem)]">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-slate-200 px-5 py-4 sm:px-6 sm:py-5">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-[0.16em] text-sky-600">Cadastro</div>
            <h2 id="contact-company-create-title" className="mt-1 text-xl font-semibold tracking-[-0.03em] text-slate-900">Nova empresa</h2>
            <p className="mt-1 text-sm text-slate-500">Cadastre a empresa e ela será selecionada neste contato.</p>
          </div>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Fechar cadastro de empresa" className="grid h-10 w-10 shrink-0 place-items-center rounded-full border border-slate-200 text-slate-500 transition hover:bg-slate-50 disabled:opacity-50">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-5 sm:px-6">
            <div className="grid gap-4 sm:grid-cols-2">
              <CompanyField label="Razão social *" value={form.name} onChange={(name) => setForm((current) => ({ ...current, name }))} required />
              <CompanyField label="Nome fantasia" value={form.tradeName} onChange={(tradeName) => setForm((current) => ({ ...current, tradeName }))} />
              <CompanyField label="CNPJ" value={form.cnpj} onChange={(cnpj) => setForm((current) => ({ ...current, cnpj }))} placeholder="00.000.000/0000-00" />
              <CompanyField label="Telefone da empresa" value={form.phone} onChange={(phone) => setForm((current) => ({ ...current, phone }))} placeholder="Informe como consta no cadastro" type="tel" />
              <CompanyField label="E-mail" value={form.email} onChange={(email) => setForm((current) => ({ ...current, email }))} type="email" />
              <CompanyField label="Site" value={form.website} onChange={(website) => setForm((current) => ({ ...current, website }))} placeholder="https://" />
              <CompanyField label="Tipo" value={form.type} onChange={(type) => setForm((current) => ({ ...current, type }))} placeholder="Lead, cliente..." />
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
                <span className="mt-1 block text-xs font-normal text-slate-400">Ativado, envia alterações no próximo ciclo automático. Desativado, alterações feitas no CRM continuam sendo recebidas.</span>
              </label>
              <div className="border-t border-slate-100 pt-4 sm:col-span-2">
                <h3 className="text-sm font-semibold text-slate-800">Atividade econômica</h3>
              </div>
              <CompanyField label="Código CNAE" value={form.cnaeCode} onChange={(cnaeCode) => setForm((current) => ({ ...current, cnaeCode }))} />
              <CompanyField label="Descrição CNAE" value={form.cnaeDescription} onChange={(cnaeDescription) => setForm((current) => ({ ...current, cnaeDescription }))} />
              <div className="border-t border-slate-100 pt-4 sm:col-span-2">
                <h3 className="text-sm font-semibold text-slate-800">Endereço</h3>
              </div>
              <div className="sm:col-span-2">
                <CompanyField label="Logradouro" value={form.addressStreet} onChange={(addressStreet) => setForm((current) => ({ ...current, addressStreet }))} />
              </div>
              <CompanyField label="Número" value={form.addressNumber} onChange={(addressNumber) => setForm((current) => ({ ...current, addressNumber }))} />
              <CompanyField label="Complemento" value={form.addressComplement} onChange={(addressComplement) => setForm((current) => ({ ...current, addressComplement }))} />
              <CompanyField label="Bairro" value={form.addressDistrict} onChange={(addressDistrict) => setForm((current) => ({ ...current, addressDistrict }))} />
              <CompanyField label="Cidade" value={form.addressCity} onChange={(addressCity) => setForm((current) => ({ ...current, addressCity }))} />
              <CompanyField label="Estado" value={form.addressState} onChange={(addressState) => setForm((current) => ({ ...current, addressState }))} />
              <CompanyField label="CEP" value={form.addressZipCode} onChange={(addressZipCode) => setForm((current) => ({ ...current, addressZipCode }))} />
            </div>
            {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p> : null}
          </div>
          <div className="flex shrink-0 flex-col-reverse gap-3 border-t border-slate-200 px-5 py-4 sm:flex-row sm:justify-end sm:px-6">
            <button type="button" onClick={onClose} disabled={saving} className="inline-flex h-11 items-center justify-center rounded-2xl border border-slate-200 px-5 text-sm font-semibold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50">Cancelar</button>
            <button type="submit" disabled={saving || !form.name.trim()} className="inline-flex h-11 items-center justify-center rounded-2xl bg-[#1A1C32] px-5 text-sm font-semibold text-white transition hover:bg-[#111426] disabled:cursor-not-allowed disabled:bg-slate-300">
              {saving ? "Salvando..." : "Criar e associar"}
            </button>
          </div>
        </form>
      </section>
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
