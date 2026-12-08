import { describe, expect, it, vi } from "vitest";
import { HubspotError, createHubspotClient } from "../../src/integrations/hubspot";

const TOKEN = "pat-secret-token";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const asFetch = (f: unknown) => f as typeof fetch;
async function all<T>(g: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of g) out.push(x);
  return out;
}

describe("pagination", () => {
  it("follows paging.next.after and sends Bearer token", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(json({ results: [{ id: "1" }], paging: { next: { after: "A" } } }))
      .mockResolvedValueOnce(json({ results: [{ id: "2" }] }));
    const r = await all(createHubspotClient(TOKEN, asFetch(f)).listCompanies());
    expect(r.map((x) => x.id)).toEqual(["1", "2"]);
    expect(f).toHaveBeenCalledTimes(2);
    const [url1, init1] = f.mock.calls[0]!;
    const [url2] = f.mock.calls[1]!;
    expect(new URL(url1).searchParams.has("after")).toBe(false);
    expect(new URL(url2).searchParams.get("after")).toBe("A");
    expect(init1.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(url1).not.toContain(TOKEN);
  });

  it("listContacts requests the contact properties", async () => {
    const f = vi.fn().mockResolvedValue(json({ results: [] }));
    await all(createHubspotClient(TOKEN, asFetch(f)).listContacts());
    const props = new URL(f.mock.calls[0]![0]).searchParams.get("properties")!.split(",");
    expect(props).toEqual(
      expect.arrayContaining([
        "email", "firstname", "lastname", "jobtitle", "country", "hs_linkedin_url",
        "hs_lead_status", "hs_email_optout", "hs_sequences_is_enrolled", "hubspot_owner_id", "associatedcompanyid",
      ]),
    );
  });

  it("with since uses search with hs_lastmodifieddate GTE and body after", async () => {
    const since = new Date("2026-01-02T00:00:00Z");
    const f = vi
      .fn()
      .mockResolvedValueOnce(json({ results: [{ id: "1" }], paging: { next: { after: "B" } } }))
      .mockResolvedValueOnce(json({ results: [{ id: "2" }] }));
    const r = await all(createHubspotClient(TOKEN, asFetch(f)).listContacts(since));
    expect(r).toHaveLength(2);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toContain("/crm/v3/objects/contacts/search");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body);
    expect(body.filterGroups[0].filters[0]).toEqual({
      propertyName: "lastmodifieddate",
      operator: "GTE",
      value: String(since.getTime()),
    });
    expect(JSON.parse(f.mock.calls[1]![1].body).after).toBe("B");
  });

  it("listCompanies(since) filters on hs_lastmodifieddate", async () => {
    const f = vi.fn().mockResolvedValue(json({ results: [] }));
    await all(createHubspotClient(TOKEN, asFetch(f)).listCompanies(new Date("2026-01-02T00:00:00Z")));
    const body = JSON.parse(f.mock.calls[0]![1].body);
    expect(body.filterGroups[0].filters[0].propertyName).toBe("hs_lastmodifieddate");
  });

  it("listOwners maps id and email", async () => {
    const f = vi.fn().mockResolvedValue(json({ results: [{ id: "77", email: "a@b.com" }] }));
    const r = await all(createHubspotClient(TOKEN, asFetch(f)).listOwners());
    expect(r).toEqual([{ id: "77", email: "a@b.com" }]);
  });

  it("listDeals asks for associations and filters by since client-side", async () => {
    const f = vi.fn().mockResolvedValue(
      json({
        results: [
          { id: "old", properties: { hs_lastmodifieddate: "2025-01-01T00:00:00Z" } },
          { id: "new", properties: { hs_lastmodifieddate: "2026-06-01T00:00:00Z" } },
        ],
      }),
    );
    const r = await all(createHubspotClient(TOKEN, asFetch(f)).listDeals(new Date("2026-01-01T00:00:00Z")));
    expect(r.map((x) => x.id)).toEqual(["new"]);
    expect(new URL(f.mock.calls[0]![0]).searchParams.get("associations")).toBe("companies,contacts");
  });
});

describe("listDealPipelines", () => {
  it("returns stage ids flagged isClosed", async () => {
    const f = vi.fn().mockResolvedValue(
      json({
        results: [
          { stages: [{ id: "a", metadata: { isClosed: "false" } }, { id: "won", metadata: { isClosed: "true" } }] },
          { stages: [{ id: "lost2", metadata: { isClosed: "true" } }, { id: "b" }] },
        ],
      }),
    );
    const r = await createHubspotClient(TOKEN, asFetch(f)).listDealPipelines();
    expect(r).toEqual(["won", "lost2"]);
    expect(f.mock.calls[0]![0]).toContain("/crm/v3/pipelines/deals");
  });
});

describe("listEngagements", () => {
  it("reads associated notes, emails, calls and meetings", async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/associations/notes")) return json({ results: [{ toObjectId: 11 }] });
      if (url.includes("/associations/")) return json({ results: [] });
      if (url.includes("/objects/notes/batch/read")) {
        expect(JSON.parse(String(init!.body)).inputs).toEqual([{ id: "11" }]);
        return json({ results: [{ id: "11", properties: { hs_note_body: "hi" } }] });
      }
      throw new Error("unexpected " + url);
    });
    const r = await all(createHubspotClient(TOKEN, asFetch(f)).listEngagements("c1"));
    expect(r).toEqual([{ type: "note", id: "11", properties: { hs_note_body: "hi" } }]);
    expect(f.mock.calls.map((c) => c[0]).filter((u) => u.includes("/associations/")).length).toBe(4);
  });
});

describe("errors", () => {
  it("HTTP failure -> HubspotError without token", async () => {
    const f = vi.fn().mockResolvedValue(json({}, 401));
    const e = await all(createHubspotClient(TOKEN, asFetch(f)).listOwners()).catch((x) => x);
    expect(e).toBeInstanceOf(HubspotError);
    expect(e.status).toBe(401);
    expect(e.message).not.toContain(TOKEN);
  });
  it("network failure -> status 0", async () => {
    const f = vi.fn().mockRejectedValue(new Error(`boom ${TOKEN}`));
    const e = await all(createHubspotClient(TOKEN, asFetch(f)).listOwners()).catch((x) => x);
    expect(e).toBeInstanceOf(HubspotError);
    expect(e.status).toBe(0);
    expect(e.message).not.toContain(TOKEN);
  });
  it("non-JSON -> HubspotError", async () => {
    const f = vi.fn().mockResolvedValue(new Response("<html>", { status: 200 }));
    await expect(all(createHubspotClient(TOKEN, asFetch(f)).listOwners())).rejects.toBeInstanceOf(HubspotError);
  });
  it("retries a 5xx with backoff and then succeeds", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = vi
      .fn()
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 500))
      .mockResolvedValueOnce(json({ results: [{ id: "9", email: "x@startrh.io" }] }));
    const r = await all(createHubspotClient(TOKEN, asFetch(f), sleep).listOwners());
    expect(r).toEqual([{ id: "9", email: "x@startrh.io" }]);
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([1000, 2000]);
  });
  it("gives up after 4 attempts with a HubspotError", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = vi.fn().mockResolvedValue(json({}, 502));
    const e = await all(createHubspotClient(TOKEN, asFetch(f), sleep).listOwners()).catch((x) => x);
    expect(e).toBeInstanceOf(HubspotError);
    expect(e.status).toBe(502);
    expect(f).toHaveBeenCalledTimes(4);
    expect(e.message).not.toContain(TOKEN);
  });
  it("caps a long Retry-After at 10 s and does not retry other 4xx", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "60" } }))
      .mockResolvedValueOnce(json({}, 404));
    const e = await all(createHubspotClient(TOKEN, asFetch(f), sleep).listOwners()).catch((x) => x);
    expect(sleep).toHaveBeenCalledWith(10_000);
    expect(e.status).toBe(404);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("contactsPage returns one page and its next cursor", async () => {
    const f = vi.fn().mockResolvedValue(json({ results: [{ id: "1" }], paging: { next: { after: "Z" } } }));
    const page = await createHubspotClient(TOKEN, asFetch(f)).contactsPage("Y");
    expect(page).toEqual({ results: [{ id: "1" }], after: "Z" });
    expect(new URL(f.mock.calls[0]![0]).searchParams.get("after")).toBe("Y");
  });
  it("retries once on 429", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(json({ results: [] }));
    await all(createHubspotClient(TOKEN, asFetch(f), sleep).listOwners());
    expect(sleep).toHaveBeenCalledWith(2000);
  });
});
