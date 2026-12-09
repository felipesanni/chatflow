export type CrmResource = 'companies' | 'contacts';

export type CrmRecord = {
  id: string;
  [key: string]: unknown;
};

export type CrmListPage = {
  items: CrmRecord[];
  nextCursor: string | null;
  hasMore: boolean;
};

export class CrmApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly resource: CrmResource,
  ) {
    super(message);
    this.name = 'CrmApiError';
  }
}

export class CrmApiClient {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly token: string) {
    this.baseUrl = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  }

  private resourceUrl(resource: CrmResource, recordId?: string) {
    const suffix = recordId ? `/${encodeURIComponent(recordId)}` : '';
    return new URL(`api/v1/${resource}${suffix}`, this.baseUrl);
  }

  private async request<T>(
    resource: CrmResource,
    url: URL,
    init: RequestInit = {},
  ): Promise<{ data: T; etag: string | null }> {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${this.token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    });

    if (!response.ok) {
      throw new CrmApiError(`CRM_API_${response.status}_${resource.toUpperCase()}`, response.status, resource);
    }

    const data = response.status === 204 ? null : await response.json() as T;
    return { data: data as T, etag: response.headers.get('etag') };
  }

  async listPage(
    resource: CrmResource,
    options: { from?: Date; to: Date; cursor?: string | null },
  ): Promise<CrmListPage> {
    const url = this.resourceUrl(resource);
    url.searchParams.set('pageSize', '100');
    if (options.from) url.searchParams.set('updatedAtFrom', options.from.toISOString());
    url.searchParams.set('updatedAtTo', options.to.toISOString());
    if (options.cursor) url.searchParams.set('cursor', options.cursor);

    const { data } = await this.request<CrmListPage>(resource, url);
    if (!data || !Array.isArray(data.items)) {
      throw new CrmApiError(`CRM_API_INVALID_${resource.toUpperCase()}_PAGE`, 502, resource);
    }

    return {
      items: data.items.filter((item): item is CrmRecord => typeof item?.id === 'string'),
      nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
      hasMore: data.hasMore === true,
    };
  }

  async listByPhone(phone: string): Promise<CrmRecord[]> {
    const url = this.resourceUrl('contacts');
    url.searchParams.set('phone', phone);
    url.searchParams.set('limit', '100');
    const { data } = await this.request<CrmRecord[]>('contacts', url);
    return Array.isArray(data) ? data.filter((item) => typeof item?.id === 'string') : [];
  }

  async listByCnpj(cnpj: string): Promise<CrmRecord[]> {
    const url = this.resourceUrl('companies');
    url.searchParams.set('cnpj', cnpj);
    url.searchParams.set('limit', '100');
    const { data } = await this.request<CrmRecord[]>('companies', url);
    return Array.isArray(data) ? data.filter((item) => typeof item?.id === 'string') : [];
  }

  async getRecord(resource: CrmResource, id: string) {
    return this.request<CrmRecord>(resource, this.resourceUrl(resource, id));
  }

  async createRecord(resource: CrmResource, payload: Record<string, unknown>, idempotencyKey: string) {
    return this.request<CrmRecord>(resource, this.resourceUrl(resource), {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(payload),
    });
  }

  async patchRecord(
    resource: CrmResource,
    id: string,
    payload: Record<string, unknown>,
    etag: string,
  ) {
    return this.request<CrmRecord>(resource, this.resourceUrl(resource, id), {
      method: 'PATCH',
      headers: { 'If-Match': etag },
      body: JSON.stringify(payload),
    });
  }
}
