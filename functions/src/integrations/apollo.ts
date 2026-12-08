import { normalizeDomain } from "@crm/shared";

const BASE_URL = "https://api.apollo.io/api/v1";
const MAX_RETRY_WAIT_MS = 10_000;

export interface ApolloPersonHit {
  id: string;
  firstName: string;
  title: string;
  organizationName: string;
  organizationDomain: string | null;
  apolloOrgId: string | null;
  hasEmail: boolean;
  /** Definite yes only: api_search's `has_direct_phone` is "Yes" or "Maybe: please request ..." (docs; live shape unconfirmed). */
  hasDirectPhone: boolean;
}

export interface ApolloPersonFull {
  id: string;
  firstName: string;
  lastName: string;
  title: string;
  email: string | null;
  emailStatus: string | null;
  linkedinUrl: string | null;
  country: string | null;
  organizationName: string;
  organizationDomain: string | null;
  apolloOrgId: string | null;
}

/** `has_direct_phone` is a string ("Yes" / "Maybe: ..."); accept only a definite yes. */
function isDefiniteYes(v: unknown): boolean {
  return v === true || (typeof v === "string" && v.trim().toLowerCase() === "yes");
}

export class ApolloError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApolloError";
  }
}

interface RawOrg {
  id?: string | null;
  name?: string | null;
  primary_domain?: string | null;
  website_url?: string | null;
}

function orgDomain(org: RawOrg | null | undefined): string | null {
  const raw = org?.primary_domain || org?.website_url;
  return raw ? normalizeDomain(raw) : null;
}

export interface SearchQuery {
  personTitles: string[];
  employeeRanges: string[];
  industries: string[];
  domains?: string[];
  page: number;
  perPage: number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createApolloClient(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
) {
  async function post(path: string, params: URLSearchParams): Promise<unknown> {
    const url = `${BASE_URL}${path}?${params.toString()}`;
    const init: RequestInit = {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
    };
    // Errors never include the URL: it carries the query params.
    const send = async (): Promise<Response> => {
      try {
        return await fetchFn(url, init);
      } catch {
        throw new ApolloError(0, `Apollo network error calling ${path}`);
      }
    };
    let res = await send();
    if (res.status === 429) {
      const secs = Number(res.headers.get("retry-after"));
      const waitMs = Math.min(Number.isFinite(secs) && secs > 0 ? secs * 1000 : 1000, MAX_RETRY_WAIT_MS);
      await sleep(waitMs);
      res = await send();
    }
    if (!res.ok) throw new ApolloError(res.status, `Apollo request to ${path} failed with HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new ApolloError(res.status, `Apollo returned a non-JSON response from ${path}`);
    }
  }

  return {
    /**
     * Asks Apollo to reveal a phone. The sync response never carries it: Apollo POSTs the result to
     * `webhookUrl` (which embeds our secret token, so it must never be logged).
     */
    async requestPhone(person: { apolloPersonId?: string; email?: string }, webhookUrl: string): Promise<{ personId?: string }> {
      const p = new URLSearchParams({ reveal_phone_number: "true", webhook_url: webhookUrl });
      if (person.apolloPersonId) p.set("id", person.apolloPersonId);
      else if (person.email) p.set("email", person.email);
      else throw new Error("requestPhone needs an apolloPersonId or an email");
      const body = (await post("/people/match", p)) as { person?: { id?: string | null } | null };
      const id = body?.person?.id;
      return id ? { personId: id } : {}; // response shape unconfirmed; live check pending
    },

    async searchPeople(q: SearchQuery): Promise<{ hits: ApolloPersonHit[]; totalPages: number }> {
      const p = new URLSearchParams();
      for (const t of q.personTitles) p.append("person_titles[]", t);
      p.append("person_locations[]", "Brazil");
      for (const r of q.employeeRanges) p.append("organization_num_employees_ranges[]", r);
      for (const i of q.industries) p.append("organization_industries[]", i);
      for (const d of q.domains ?? []) p.append("q_organization_domains_list[]", d);
      p.set("page", String(q.page));
      p.set("per_page", String(q.perPage));
      const body = (await post("/mixed_people/api_search", p)) as {
        total_entries?: number;
        people?: Array<{
          id: string;
          first_name?: string | null;
          title?: string | null;
          has_email?: boolean;
          has_direct_phone?: boolean | string | null;
          organization_id?: string | null;
          organization?: RawOrg | null;
        }>;
      };
      const hits = (body.people ?? []).map((x) => ({
        id: x.id,
        firstName: x.first_name ?? "",
        title: x.title ?? "",
        organizationName: x.organization?.name ?? "",
        organizationDomain: orgDomain(x.organization),
        apolloOrgId: x.organization?.id ?? x.organization_id ?? null,
        hasEmail: x.has_email === true,
        hasDirectPhone: isDefiniteYes(x.has_direct_phone),
      }));
      // The documented response has no pagination block, only total_entries.
      const totalPages = Math.ceil((body.total_entries ?? 0) / q.perPage);
      return { hits, totalPages };
    },

    async matchPerson(id: string): Promise<ApolloPersonFull | null> {
      const p = new URLSearchParams({ id, reveal_personal_emails: "false" });
      const body = (await post("/people/match", p)) as {
        person?: {
          id: string;
          first_name?: string | null;
          last_name?: string | null;
          title?: string | null;
          email?: string | null;
          email_status?: string | null;
          linkedin_url?: string | null;
          country?: string | null;
          organization_id?: string | null;
          organization?: RawOrg | null;
        } | null;
      };
      const x = body.person;
      if (!x) return null;
      return {
        id: x.id,
        firstName: x.first_name ?? "",
        lastName: x.last_name ?? "",
        title: x.title ?? "",
        email: x.email ?? null,
        emailStatus: x.email_status ?? null,
        linkedinUrl: x.linkedin_url ?? null,
        country: x.country ?? null,
        organizationName: x.organization?.name ?? "",
        organizationDomain: orgDomain(x.organization),
        apolloOrgId: x.organization_id ?? x.organization?.id ?? null,
      };
    },
  };
}

export type ApolloClient = ReturnType<typeof createApolloClient>;
