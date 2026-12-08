import { describe, expect, it, vi } from "vitest";
import searchFixture from "../fixtures/apollo-search.json";
import matchFixture from "../fixtures/apollo-match.json";
import { ApolloError, createApolloClient } from "../../src/integrations/apollo";

const KEY = "secret-key-123";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const q = {
  personTitles: ["Marketing Director"],
  employeeRanges: ["11,50"],
  industries: ["marketing & advertising"],
  page: 2,
  perPage: 100,
};
const params = (url: string) => new URL(url).searchParams;
const asFetch = (f: unknown) => f as typeof fetch;

describe("searchPeople", () => {
  it("always sends Brazil, maps domains, key only in header", async () => {
    const fetchFn = vi.fn(async () => json(searchFixture));
    const c = createApolloClient(KEY, asFetch(fetchFn));
    await c.searchPeople({ ...q, domains: ["exemplo.com.br"] });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const p = params(url);
    expect(init.method).toBe("POST");
    expect(p.getAll("person_locations[]")).toEqual(["Brazil"]);
    expect(p.getAll("q_organization_domains_list[]")).toEqual(["exemplo.com.br"]);
    expect(p.getAll("person_titles[]")).toEqual(["Marketing Director"]);
    expect(p.getAll("organization_num_employees_ranges[]")).toEqual(["11,50"]);
    expect(p.getAll("organization_industries[]")).toEqual(["marketing & advertising"]);
    expect(p.get("page")).toBe("2");
    expect(p.get("per_page")).toBe("100");
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
    expect(url).not.toContain(KEY);
  });

  it("omits industry and domain params when empty", async () => {
    const fetchFn = vi.fn(async () => json(searchFixture));
    await createApolloClient(KEY, asFetch(fetchFn)).searchPeople({ ...q, industries: [] });
    const p = params((fetchFn.mock.calls[0] as unknown as [string])[0]);
    expect(p.has("organization_industries[]")).toBe(false);
    expect(p.has("q_organization_domains_list[]")).toBe(false);
    expect(p.getAll("person_locations[]")).toEqual(["Brazil"]);
  });

  it("maps the fixture to hits", async () => {
    const c = createApolloClient(KEY, asFetch(async () => json(searchFixture)));
    const r = await c.searchPeople(q);
    expect(r.totalPages).toBe(3);
    expect(r.hits).toEqual([
      {
        id: "p_synth_0001",
        firstName: "Alice",
        title: "Diretora de Marketing",
        organizationName: "Empresa Exemplo Ltda",
        organizationDomain: "exemplo.com.br",
        apolloOrgId: "org_synth_0001",
        hasEmail: true,
        hasDirectPhone: true,
      },
      {
        id: "p_synth_0002",
        firstName: "Bruno",
        title: "",
        organizationName: "Outra Empresa SA",
        organizationDomain: null,
        apolloOrgId: null,
        hasEmail: false,
        hasDirectPhone: false,
      },
    ]);
  });
});

describe("matchPerson", () => {
  it("maps the fixture and never reveals personal emails", async () => {
    const fetchFn = vi.fn(async () => json(matchFixture));
    const r = await createApolloClient(KEY, asFetch(fetchFn)).matchPerson("p_synth_0001");
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const p = params(url);
    expect(p.get("id")).toBe("p_synth_0001");
    expect(p.get("reveal_personal_emails")).toBe("false");
    expect(p.has("reveal_phone_number")).toBe(false);
    expect(url).not.toContain(KEY);
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe(KEY);
    expect(r).toEqual({
      id: "p_synth_0001",
      firstName: "Alice",
      lastName: "Exemplo",
      title: "Diretora de Marketing",
      email: "alice@exemplo.com.br",
      emailStatus: "verified",
      linkedinUrl: "http://www.linkedin.com/in/alice-exemplo",
      country: "Brazil",
      organizationName: "Empresa Exemplo Ltda",
      organizationDomain: "exemplo.com.br",
      apolloOrgId: "org_synth_0001",
    });
  });

  it("returns null when no person", async () => {
    const c = createApolloClient(KEY, asFetch(async () => json({ person: null })));
    expect(await c.matchPerson("x")).toBeNull();
  });
});

describe("errors and retry", () => {
  it("retries once after 429 using retry-after, capped at 10s", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(json({}, 429, { "retry-after": "60" }))
      .mockResolvedValueOnce(json(searchFixture));
    const sleep = vi.fn(async () => {});
    const c = createApolloClient(KEY, asFetch(fetchFn), sleep);
    const r = await c.searchPeople(q);
    expect(r.hits).toHaveLength(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(10_000);
  });

  it("a second 429 rejects with ApolloError", async () => {
    const fetchFn = vi.fn(async () => json({}, 429, { "retry-after": "1" }));
    const c = createApolloClient(KEY, asFetch(fetchFn), async () => {});
    await expect(c.searchPeople(q)).rejects.toMatchObject({ status: 429 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("401 rejects with ApolloError status 401", async () => {
    const c = createApolloClient(KEY, asFetch(async () => json({ error: "no" }, 401)));
    await expect(c.searchPeople(q)).rejects.toMatchObject({ name: "ApolloError", status: 401 });
  });

  it("network failure rejects with ApolloError status 0 and no URL", async () => {
    const c = createApolloClient(
      KEY,
      asFetch(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const err = await c.matchPerson("x").catch((e) => e);
    expect(err).toBeInstanceOf(ApolloError);
    expect(err.status).toBe(0);
    expect(err.message).not.toContain("http");
  });

  it("200 with non-JSON body rejects with ApolloError and no URL", async () => {
    const c = createApolloClient(KEY, asFetch(async () => new Response("<html>oops</html>", { status: 200 })));
    const err = await c.matchPerson("x").catch((e) => e);
    expect(err).toBeInstanceOf(ApolloError);
    expect(err.status).toBe(200);
    expect(err.message).not.toContain("http");
  });

  it("500 rejects with ApolloError status 500 without leaking the key", async () => {
    const c = createApolloClient(KEY, asFetch(async () => json({ error: "boom" }, 500)));
    const err = await c.matchPerson("x").catch((e) => e);
    expect(err).toBeInstanceOf(ApolloError);
    expect(err.status).toBe(500);
    expect(err.message).not.toContain(KEY);
  });
});

describe("requestPhone", () => {
  it("asks to reveal the phone by id with a webhook url, key only in header", async () => {
    const fetchFn = vi.fn(async () => json({ person: { id: "p1" }, phone_enrichment: { status: "pending" } }));
    const hook = "https://x.cloudfunctions.net/apolloPhoneWebhook?token=t0k";
    await createApolloClient(KEY, asFetch(fetchFn)).requestPhone({ apolloPersonId: "p1", email: "a@b.com" }, hook);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    const p = params(url);
    expect(new URL(url).pathname).toBe("/api/v1/people/match");
    expect(init.method).toBe("POST");
    expect(p.get("reveal_phone_number")).toBe("true");
    expect(p.get("webhook_url")).toBe(hook);
    expect(p.get("id")).toBe("p1");
    expect(p.has("email")).toBe(false);
    expect(url).not.toContain(KEY);
  });

  it("falls back to the email and never includes the webhook url in errors", async () => {
    const fetchFn = vi.fn(async () => json({}, 400));
    const c = createApolloClient(KEY, asFetch(fetchFn));
    const err = await c.requestPhone({ email: "a@b.com" }, "https://h/x?token=t0k").catch((e) => e);
    expect(params((fetchFn.mock.calls[0] as unknown as [string])[0]).get("email")).toBe("a@b.com");
    expect(err).toBeInstanceOf(ApolloError);
    expect(err.message).not.toContain("t0k");
  });
});

describe("requestPhone result", () => {
  it("returns the person id from the sync response, or none", async () => {
    const hook = "https://h/x?token=t";
    const c1 = createApolloClient(KEY, asFetch(async () => json({ person: { id: "pX" } })));
    expect(await c1.requestPhone({ email: "a@b.com" }, hook)).toEqual({ personId: "pX" });
    const c2 = createApolloClient(KEY, asFetch(async () => json({ person: null })));
    expect(await c2.requestPhone({ email: "a@b.com" }, hook)).toEqual({});
  });
});
