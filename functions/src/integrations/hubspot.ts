const BASE_URL = "https://api.hubapi.com";
const MAX_RETRY_WAIT_MS = 10_000;
const MAX_ATTEMPTS = 4;
const PAGE_SIZE = 100;

// HubSpot default contact property internal names. The public docs only show the display
// names ("LinkedIn URL", "Currently in sequence"); a custom account may use another name.
export const CONTACT_PROPERTIES = [
  "email",
  "firstname",
  "lastname",
  "jobtitle",
  "country",
  "hs_linkedin_url",
  "hs_lead_status",
  "hs_email_optout",
  "hs_sequences_is_enrolled",
  "hubspot_owner_id",
  "associatedcompanyid",
];
const COMPANY_PROPERTIES = ["name", "domain", "website", "hubspot_owner_id"];
const DEAL_PROPERTIES = ["dealname", "amount", "dealstage", "hubspot_owner_id"];

export interface HubspotRecord {
  id: string;
  properties: Record<string, string | null | undefined>;
  associations?: Record<string, { results?: Array<{ id: string }> }>;
}

export interface HubspotOwner {
  id: string;
  email: string;
}

export type EngagementType = "note" | "email" | "call" | "meeting";

export interface HubspotEngagement {
  type: EngagementType;
  id: string;
  properties: Record<string, string | null | undefined>;
}

const ENGAGEMENTS: Array<{ type: EngagementType; object: string; properties: string[] }> = [
  { type: "note", object: "notes", properties: ["hs_note_body", "hs_timestamp", "hubspot_owner_id"] },
  {
    type: "email",
    object: "emails",
    properties: ["hs_email_subject", "hs_email_text", "hs_email_direction", "hs_timestamp", "hubspot_owner_id"],
  },
  {
    type: "call",
    object: "calls",
    properties: ["hs_call_title", "hs_call_body", "hs_call_disposition", "hs_timestamp", "hubspot_owner_id"],
  },
  {
    type: "meeting",
    object: "meetings",
    properties: ["hs_meeting_title", "hs_meeting_body", "hs_meeting_outcome", "hs_timestamp", "hubspot_owner_id"],
  },
];

export class HubspotError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HubspotError";
  }
}

interface Page<T> {
  results?: T[];
  paging?: { next?: { after?: string } };
}

/** One page of records and the cursor of the next page (null on the last page). */
export interface RecordPage {
  results: HubspotRecord[];
  after: string | null;
}

const retryable = (status: number) => status === 429 || status >= 500;

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createHubspotClient(
  token: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = defaultSleep,
) {
  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const route = path.split("?")[0];
    // Errors never include the token or the query string.
    const send = async (): Promise<Response> => {
      try {
        return await fetchFn(`${BASE_URL}${path}`, init);
      } catch {
        throw new HubspotError(0, `HubSpot network error calling ${route}`);
      }
    };
    // 429 and 5xx are retried with backoff (Retry-After when given), each wait capped at 10 s.
    let res = await send();
    for (let attempt = 1; attempt < MAX_ATTEMPTS && retryable(res.status); attempt++) {
      const secs = Number(res.headers.get("retry-after"));
      const backoff = 1000 * 2 ** (attempt - 1);
      await sleep(Math.min(Number.isFinite(secs) && secs > 0 ? secs * 1000 : backoff, MAX_RETRY_WAIT_MS));
      res = await send();
    }
    if (!res.ok) throw new HubspotError(res.status, `HubSpot request to ${route} failed with HTTP ${res.status}`);
    try {
      return await res.json();
    } catch {
      throw new HubspotError(res.status, `HubSpot returned a non-JSON response from ${route}`);
    }
  }

  async function* paged<T>(fetchPage: (after: string | null) => Promise<unknown>): AsyncGenerator<T> {
    let after: string | null = null;
    do {
      const page = (await fetchPage(after)) as Page<T>;
      for (const r of page.results ?? []) yield r;
      after = page.paging?.next?.after ?? null;
    } while (after);
  }

  const toPage = (raw: unknown): RecordPage => {
    const page = raw as Page<HubspotRecord>;
    return { results: page.results ?? [], after: page.paging?.next?.after ?? null };
  };

  function objectsPage(
    object: string,
    properties: string[],
    modifiedProperty: string,
    after: string | null,
    since?: Date,
  ): Promise<RecordPage> {
    if (since) {
      return request("POST", `/crm/v3/objects/${object}/search`, {
        filterGroups: [
          {
            filters: [{ propertyName: modifiedProperty, operator: "GTE", value: String(since.getTime()) }],
          },
        ],
        properties,
        limit: PAGE_SIZE,
        ...(after ? { after } : {}),
      }).then(toPage);
    }
    const p = new URLSearchParams({ limit: String(PAGE_SIZE), properties: properties.join(",") });
    if (after) p.set("after", after);
    return request("GET", `/crm/v3/objects/${object}?${p.toString()}`).then(toPage);
  }

  // The search endpoint does not return associations, so deals use the list endpoint with
  // `associations` and filter by hs_lastmodifieddate on our side.
  async function dealsPage(after: string | null, since?: Date): Promise<RecordPage> {
    const p = new URLSearchParams({
      limit: String(PAGE_SIZE),
      properties: [...DEAL_PROPERTIES, "hs_lastmodifieddate"].join(","),
      associations: "companies,contacts",
    });
    if (after) p.set("after", after);
    const page = toPage(await request("GET", `/crm/v3/objects/deals?${p.toString()}`));
    if (since) {
      page.results = page.results.filter((d) => {
        const modified = Date.parse(d.properties?.hs_lastmodifieddate ?? "");
        return !(Number.isFinite(modified) && modified < since.getTime());
      });
    }
    return page;
  }

  async function* allPages(fetchPage: (after: string | null) => Promise<RecordPage>): AsyncGenerator<HubspotRecord> {
    let after: string | null = null;
    do {
      const page = await fetchPage(after);
      yield* page.results;
      after = page.after;
    } while (after);
  }

  const companiesPage = (after: string | null, since?: Date) =>
    objectsPage("companies", COMPANY_PROPERTIES, "hs_lastmodifieddate", after, since);
  // Contacts expose `lastmodifieddate`; companies and deals use `hs_lastmodifieddate`.
  const contactsPage = (after: string | null, since?: Date) =>
    objectsPage("contacts", CONTACT_PROPERTIES, "lastmodifieddate", after, since);

  return {
    async *listOwners(): AsyncGenerator<HubspotOwner> {
      const owners = paged<{ id: string; email?: string | null }>((after) => {
        const p = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (after) p.set("after", after);
        return request("GET", `/crm/v3/owners?${p.toString()}`);
      });
      for await (const o of owners) yield { id: String(o.id), email: o.email ?? "" };
    },

    /** Stage ids that HubSpot marks as closed (metadata.isClosed) across all deal pipelines. */
    async listDealPipelines(): Promise<string[]> {
      const body = (await request("GET", "/crm/v3/pipelines/deals")) as {
        results?: Array<{ stages?: Array<{ id: string; metadata?: { isClosed?: string | boolean } }> }>;
      };
      const closed: string[] = [];
      for (const p of body.results ?? []) {
        for (const st of p.stages ?? []) if (String(st.metadata?.isClosed) === "true") closed.push(String(st.id));
      }
      return closed;
    },

    /** Page-at-a-time readers: the import checkpoints the returned `after` cursor. */
    companiesPage,
    contactsPage,
    dealsPage,

    listCompanies: (since?: Date) => allPages((after) => companiesPage(after, since)),
    listContacts: (since?: Date) => allPages((after) => contactsPage(after, since)),
    listDeals: (since?: Date) => allPages((after) => dealsPage(after, since)),

    async *listEngagements(contactId: string): AsyncGenerator<HubspotEngagement> {
      const cid = encodeURIComponent(contactId);
      for (const eng of ENGAGEMENTS) {
        const ids: string[] = [];
        const links = paged<{ toObjectId: number | string }>((after) => {
          const p = new URLSearchParams({ limit: String(PAGE_SIZE) });
          if (after) p.set("after", after);
          return request("GET", `/crm/v4/objects/contacts/${cid}/associations/${eng.object}?${p.toString()}`);
        });
        for await (const l of links) ids.push(String(l.toObjectId));
        for (let i = 0; i < ids.length; i += PAGE_SIZE) {
          const batch = (await request("POST", `/crm/v3/objects/${eng.object}/batch/read`, {
            properties: eng.properties,
            inputs: ids.slice(i, i + PAGE_SIZE).map((id) => ({ id })),
          })) as Page<HubspotRecord>;
          for (const r of batch.results ?? []) yield { type: eng.type, id: r.id, properties: r.properties ?? {} };
        }
      }
    },
  };
}

export type HubspotClient = ReturnType<typeof createHubspotClient>;
