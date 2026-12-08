import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { ingestPerson } from "../../src/services/ingest";
import type { ApolloClient, ApolloPersonFull, ApolloPersonHit } from "../../src/integrations/apollo";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";

const NOW = new Date("2026-12-10T15:00:00Z");

function hit(id: string, org = "Acme", over: Partial<ApolloPersonHit> = {}): ApolloPersonHit {
  return {
    id,
    firstName: "Ana",
    title: "CEO",
    organizationName: org,
    organizationDomain: null,
    apolloOrgId: null,
    hasEmail: true,
    hasDirectPhone: false,
    ...over,
  };
}

function person(id: string, over: Partial<ApolloPersonFull> = {}): ApolloPersonFull {
  return {
    id,
    firstName: "Ana",
    lastName: "Silva",
    title: "CEO",
    email: `${id}@acme.com`,
    emailStatus: "verified",
    linkedinUrl: `https://www.linkedin.com/in/${id}`,
    country: "Brazil",
    organizationName: "Acme",
    organizationDomain: "acme.com",
    apolloOrgId: "org-acme",
    ...over,
  };
}

function fakeApollo(people: Record<string, ApolloPersonFull | null>) {
  const matchPerson = vi.fn(async (id: string) => people[id] ?? null);
  const searchPeople = vi.fn(async () => ({ hits: [], totalPages: 0 }));
  return { client: { matchPerson, searchPeople } as unknown as ApolloClient, matchPerson };
}

async function seedUser(email: string, over: Record<string, unknown> = {}) {
  await db.doc(`users/${email}`).set({
    email,
    uid: null,
    name: email,
    active: true,
    inRotation: true,
    rotationWeight: 1,
    maxActiveLeads: 200,
    activeLeadCount: 0,
    channelsConnected: false,
    createdAt: Timestamp.fromDate(NOW),
    ...over,
  });
}

async function seedCompany(domain: string, ownerEmail: string) {
  await db.doc(`companies/${domain}`).set({
    domain,
    name: domain,
    nameLower: domain,
    apolloOrgId: null,
    hubspotId: null,
    ownerEmail,
    ownershipAnchorAt: Timestamp.fromDate(new Date("2026-12-01T00:00:00Z")),
    activeCadenceCount: 0,
    openDealCount: 0,
    allContactsDisqualified: false,
    source: "apollo_auto",
    createdAt: Timestamp.fromDate(NOW),
    updatedAt: Timestamp.fromDate(NOW),
  });
}

async function contacts() {
  return (await db.collection("contacts").get()).docs.map((d) => d.data());
}

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await seedUser("a@startrh.io");
  await seedUser("b@startrh.io");
});

describe("ingestPerson", () => {
  it("new person of new company is created and rotated; other company goes to next SDR", async () => {
    const { client } = fakeApollo({
      p1: person("p1"),
      p2: person("p2", { organizationDomain: "beta.com.br", apolloOrgId: "org-beta", organizationName: "Beta" }),
    });
    const r1 = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r1).toMatchObject({ outcome: "created", ownerEmail: "a@startrh.io" });
    expect(r1.contactId).toBeTruthy();
    expect(r1.previousOwnerEmail).toBeUndefined();

    const c = (await db.doc(`contacts/${r1.contactId}`).get()).data()!;
    expect(c).toMatchObject({
      companyDomain: "acme.com",
      email: "p1@acme.com",
      linkedinSlug: "p1",
      apolloPersonId: "p1",
      ownerEmail: "a@startrh.io",
      status: "novo",
      cadenceBlocked: null,
      source: "apollo_auto",
    });
    const co = (await db.doc("companies/acme.com").get()).data()!;
    expect(co).toMatchObject({
      domain: "acme.com",
      name: "Acme",
      nameLower: "acme",
      apolloOrgId: "org-acme",
      ownerEmail: "a@startrh.io",
      activeCadenceCount: 0,
      openDealCount: 0,
      allContactsDisqualified: false,
      source: "apollo_auto",
    });
    expect(co.ownershipAnchorAt.toDate().getTime()).toBe(NOW.getTime());
    expect((await db.doc("users/a@startrh.io").get()).data()!.activeLeadCount).toBe(1);

    const r2 = await ingestPerson(hit("p2", "Beta"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r2).toMatchObject({ outcome: "created", ownerEmail: "b@startrh.io" });
    expect((await db.doc("companies/beta.com.br").get()).data()!.ownerEmail).toBe("b@startrh.io");
    expect((await db.doc("users/b@startrh.io").get()).data()!.activeLeadCount).toBe(1);
  });

  it("second person of the same company keeps the owner and does not advance rotation", async () => {
    const { client } = fakeApollo({ p1: person("p1"), p2: person("p2") });
    await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    const before = (await db.doc("system/rotation").get()).data();
    const r2 = await ingestPerson(hit("p2"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r2).toMatchObject({ outcome: "created", ownerEmail: "a@startrh.io" });
    expect((await db.doc("system/rotation").get()).data()).toEqual(before);
    expect((await db.doc("users/a@startrh.io").get()).data()!.activeLeadCount).toBe(2);
  });

  it("concurrent ingest of two contacts of the same new company yields one owner", async () => {
    const { client } = fakeApollo({ p1: person("p1"), p2: person("p2") });
    const [r1, r2] = await Promise.all([
      ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW }),
      ingestPerson(hit("p2"), { source: "apollo_auto", apollo: client, now: NOW }),
    ]);
    expect(r1.outcome).toBe("created");
    expect(r2.outcome).toBe("created");
    expect(r1.ownerEmail).toBe(r2.ownerEmail);
    const cs = await contacts();
    expect(cs).toHaveLength(2);
    expect(new Set(cs.map((c) => c.ownerEmail)).size).toBe(1);
    expect((await db.doc("companies/acme.com").get()).data()!.ownerEmail).toBe(r1.ownerEmail);
  }, 60_000);

  it("duplicate by apolloPersonId spends no credit", async () => {
    const { client, matchPerson } = fakeApollo({ p1: person("p1") });
    await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("duplicate");
    expect(matchPerson).toHaveBeenCalledTimes(1);
    expect((await db.doc("creditUsage/2026-12").get()).data()!.emailSpent).toBe(1);
  });

  it("same person with Ana@Acme.com already stored as ana@acme.com is duplicate", async () => {
    await db.collection("contacts").add({ email: "ana@acme.com", linkedinSlug: null, apolloPersonId: "other" });
    const { client } = fakeApollo({ p1: person("p1", { email: "Ana@Acme.com", linkedinUrl: null }) });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("duplicate");
    expect(await contacts()).toHaveLength(1);
  });

  it("duplicate by linkedin slug", async () => {
    await db.collection("contacts").add({ email: null, linkedinSlug: "ana-silva", apolloPersonId: "other" });
    const { client } = fakeApollo({
      p1: person("p1", { email: null, linkedinUrl: "https://linkedin.com/in/Ana-Silva/" }),
    });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("duplicate");
  });

  it("doNotContact linkedin entry → dnc, no contact", async () => {
    await db.doc("doNotContact/linkedin:ana-silva").set({ key: "linkedin:ana-silva", reason: "negativa" });
    const { client } = fakeApollo({
      p1: person("p1", { linkedinUrl: "https://www.linkedin.com/in/ana-silva" }),
    });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("dnc");
    expect(await contacts()).toHaveLength(0);
  });

  it("matchPerson returns Portugal → not_brazil, no contact", async () => {
    const { client } = fakeApollo({ p1: person("p1", { country: "Portugal" }) });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("not_brazil");
    expect(await contacts()).toHaveLength(0);
    expect((await db.doc("creditUsage/2026-12").get()).data()!.emailSpent).toBe(1);
  });

  it("no email and no linkedin → no_channel", async () => {
    const { client } = fakeApollo({ p1: person("p1", { email: null, linkedinUrl: null }) });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("no_channel");
    expect(await contacts()).toHaveLength(0);
  });

  it("budget exhausted → budget_exhausted, matchPerson not called", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, monthlyCreditCap: 0, phoneReserve: 0 });
    const { client, matchPerson } = fakeApollo({ p1: person("p1") });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("budget_exhausted");
    expect(matchPerson).not.toHaveBeenCalled();
    expect(await contacts()).toHaveLength(0);
  });

  it("company whose owner is inactive goes to rotation", async () => {
    await seedUser("x@startrh.io", { active: false });
    await seedCompany("acme.com", "x@startrh.io");
    const { client } = fakeApollo({ p1: person("p1") });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r).toMatchObject({ outcome: "created", ownerEmail: "a@startrh.io" });
    const co = (await db.doc("companies/acme.com").get()).data()!;
    expect(co.ownerEmail).toBe("a@startrh.io");
    expect(co.ownershipAnchorAt.toDate().getTime()).toBe(NOW.getTime());
  });

  it("no eligible SDR → no_owner_available, no contact", async () => {
    await seedUser("a@startrh.io", { inRotation: false });
    await seedUser("b@startrh.io", { active: false });
    const { client } = fakeApollo({ p1: person("p1") });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("no_owner_available");
    expect(await contacts()).toHaveLength(0);
    expect((await db.doc("companies/acme.com").get()).exists).toBe(false);
  });

  it("domain_list by c in company of a keeps a and reports previousOwnerEmail", async () => {
    await seedUser("c@startrh.io");
    await seedCompany("acme.com", "a@startrh.io");
    const { client } = fakeApollo({ p1: person("p1") });
    const r = await ingestPerson(hit("p1"), {
      source: "domain_list",
      uploaderEmail: "c@startrh.io",
      apollo: client,
      now: NOW,
    });
    expect(r).toMatchObject({
      outcome: "created",
      ownerEmail: "a@startrh.io",
      previousOwnerEmail: "a@startrh.io",
    });
    expect((await db.doc("companies/acme.com").get()).data()!.ownerEmail).toBe("a@startrh.io");
  });

  it("domain_list on a new company assigns the uploader", async () => {
    await seedUser("c@startrh.io");
    const { client } = fakeApollo({ p1: person("p1") });
    const r = await ingestPerson(hit("p1"), {
      source: "domain_list",
      uploaderEmail: "C@StartRH.io",
      apollo: client,
      now: NOW,
    });
    expect(r).toMatchObject({ outcome: "created", ownerEmail: "c@startrh.io" });
    expect(r.previousOwnerEmail).toBeUndefined();
    expect((await db.doc("users/c@startrh.io").get()).data()!.activeLeadCount).toBe(1);
    expect((await db.doc("system/rotation").get()).exists).toBe(false);
  });

  it("person rejected as dnc is skipped next run without match or credit", async () => {
    await db.doc("doNotContact/linkedin:ana-silva").set({ key: "linkedin:ana-silva", reason: "negativa" });
    const { client, matchPerson } = fakeApollo({
      p1: person("p1", { linkedinUrl: "https://www.linkedin.com/in/ana-silva" }),
    });
    expect((await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW })).outcome).toBe("dnc");
    const seen = (await db.doc("apolloSeen/p1").get()).data()!;
    expect(seen.outcome).toBe("dnc");
    expect(seen.at.toDate().getTime()).toBe(NOW.getTime());

    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("duplicate");
    expect(matchPerson).toHaveBeenCalledTimes(1);
    expect((await db.doc("creditUsage/2026-12").get()).data()!.emailSpent).toBe(1);
    expect(await contacts()).toHaveLength(0);
  });

  it("person rejected as not_brazil is skipped next run without match or credit", async () => {
    const { client, matchPerson } = fakeApollo({ p1: person("p1-full", { country: "Portugal" }) });
    expect((await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW })).outcome).toBe(
      "not_brazil",
    );
    expect((await db.doc("apolloSeen/p1").get()).data()!.outcome).toBe("not_brazil");
    expect((await db.doc("apolloSeen/p1-full").get()).data()!.outcome).toBe("not_brazil");

    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("duplicate");
    expect(matchPerson).toHaveBeenCalledTimes(1);
    expect((await db.doc("creditUsage/2026-12").get()).data()!.emailSpent).toBe(1);
  });

  it("created contact uses a deterministic id, stores hit id and all apollo ids, marks seen", async () => {
    const { client } = fakeApollo({ p1: person("p1-full") });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r).toMatchObject({ outcome: "created", contactId: "apollo-p1" });
    const c = (await db.doc("contacts/apollo-p1").get()).data()!;
    expect(c.apolloPersonId).toBe("p1");
    expect(c.apolloPersonIds).toEqual(["p1", "p1-full"]);
    expect((await db.doc("apolloSeen/p1").get()).data()!.outcome).toBe("created");
  });

  it("concurrent ingest of the same person creates exactly one contact", async () => {
    const { client } = fakeApollo({ p1: person("p1") });
    const results = await Promise.all([
      ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW }),
      ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW }),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["created", "duplicate"]);
    expect(await contacts()).toHaveLength(1);
    expect((await db.doc("users/a@startrh.io").get()).data()!.activeLeadCount).toBe(1);
  }, 60_000);

  it("missing domain with known apolloOrgId lands in the existing company", async () => {
    const { client } = fakeApollo({
      pa: person("pa", { organizationDomain: "acme.com", apolloOrgId: "X" }),
      pb: person("pb", { organizationDomain: null, apolloOrgId: "X" }),
    });
    const ra = await ingestPerson(hit("pa"), { source: "apollo_auto", apollo: client, now: NOW });
    const rb = await ingestPerson(hit("pb"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(rb).toMatchObject({ outcome: "created", ownerEmail: ra.ownerEmail });
    expect((await db.doc(`contacts/${rb.contactId}`).get()).data()!.companyDomain).toBe("acme.com");
    expect((await db.doc("companies/apollo-org-X").get()).exists).toBe(false);
  });

  it("missing domain → company keyed by apollo-org-<id>", async () => {
    const { client } = fakeApollo({ p1: person("p1", { organizationDomain: null, apolloOrgId: "xyz" }) });
    const r = await ingestPerson(hit("p1"), { source: "apollo_auto", apollo: client, now: NOW });
    expect(r.outcome).toBe("created");
    expect((await db.doc("companies/apollo-org-xyz").get()).exists).toBe(true);
    expect((await db.doc(`contacts/${r.contactId}`).get()).data()!.companyDomain).toBe("apollo-org-xyz");
  });
  describe("LinkedIn-only leads (no e-mail, direct phone)", () => {
    const lhit = (id: string, over: Partial<ApolloPersonHit> = {}): ApolloPersonHit => ({
      ...hit(id),
      hasEmail: false,
      hasDirectPhone: true,
      ...over,
    });
    const noEmail = (id: string, over: Partial<ApolloPersonFull> = {}) => person(id, { email: null, emailStatus: null, ...over });
    const phoneDeps = () => {
      const requestPhone = vi.fn(async () => ({}));
      return { requestPhone, deps: { apollo: { requestPhone }, token: "tok", webhookBaseUrl: "http://localhost/hook" } };
    };
    const ctx = (client: ApolloClient, phone?: ReturnType<typeof phoneDeps>["deps"]) => ({
      source: "apollo_auto" as const,
      apollo: client,
      now: NOW,
      phone,
    });

    it("no e-mail + phone signal + LinkedIn + Brazil → contact with email null, one match credit, phone requested once", async () => {
      const { client, matchPerson } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("created");
      const [c] = await contacts();
      expect(c).toMatchObject({ email: null, linkedinSlug: "p1", country: "Brazil" });
      expect(matchPerson).toHaveBeenCalledTimes(1);
      const usage = (await db.doc("creditUsage/2026-12").get()).data()!;
      expect(usage.emailSpent).toBe(1);
      expect(usage.phoneSpent).toBe(DEFAULT_SETTINGS.creditCost.phone);
      expect(requestPhone).toHaveBeenCalledTimes(1);
      expect(requestPhone.mock.calls[0]![0]).toEqual({ apolloPersonId: "p1", email: undefined });
      expect((await db.doc("contacts/apollo-p1").get()).data()!.phoneRequestedAt).not.toBeNull();
    });

    it("no e-mail + no phone signal → not ingested, no credit spent", async () => {
      const { client, matchPerson } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1", { hasDirectPhone: false }), ctx(client, deps));
      expect(r.outcome).toBe("no_channel");
      expect(await contacts()).toHaveLength(0);
      expect(matchPerson).not.toHaveBeenCalled();
      expect((await db.doc("creditUsage/2026-12").get()).exists).toBe(false);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("phone signal but the match has no LinkedIn → not ingested", async () => {
      const { client } = fakeApollo({ p1: noEmail("p1", { linkedinUrl: null }) });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("no_channel");
      expect(await contacts()).toHaveLength(0);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("no country → not ingested", async () => {
      const { client } = fakeApollo({ p1: noEmail("p1", { country: null }) });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("not_brazil");
      expect(await contacts()).toHaveLength(0);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("LinkedIn on the do-not-contact list → dnc", async () => {
      await db.doc("doNotContact/linkedin:p1").set({ key: "linkedin:p1", reason: "negativa" });
      const { client } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("dnc");
      expect(await contacts()).toHaveLength(0);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("a failing phone request does not undo the ingest", async () => {
      const { client } = fakeApollo({ p1: noEmail("p1") });
      const requestPhone = vi.fn(async () => {
        throw new Error("apollo down");
      });
      const r = await ingestPerson(lhit("p1"), ctx(client, { apollo: { requestPhone }, token: "t", webhookBaseUrl: "http://x" }));
      expect(r.outcome).toBe("created");
      expect((await db.doc("contacts/apollo-p1").get()).data()!.phoneRequestedAt).toBeNull();
      // No refund on a failed request (Task 12 ruling): the reservation stays spent.
      expect((await db.doc("creditUsage/2026-12").get()).data()!.phoneSpent).toBe(DEFAULT_SETTINGS.creditCost.phone);
    });

    it("hasEmail=true hit whose match has no e-mail and no phone signal → not ingested", async () => {
      const { client } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(hit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("no_channel");
      expect(await contacts()).toHaveLength(0);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("hasEmail=true hit whose match has no e-mail but a phone signal → ingested and phone requested", async () => {
      const { client } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(hit("p1", "Acme", { hasDirectPhone: true }), ctx(client, deps));
      expect(r.outcome).toBe("created");
      expect(requestPhone).toHaveBeenCalledTimes(1);
    });

    it("phone budget full → no match credit spent, not ingested", async () => {
      const cost = DEFAULT_SETTINGS.creditCost;
      await db.doc("config/settings").set({
        ...DEFAULT_SETTINGS,
        masterEmails: ["master@startrh.io"],
        monthlyCreditCap: cost.email + cost.phone - 1,
        phoneReserve: 0,
      });
      const { client, matchPerson } = fakeApollo({ p1: noEmail("p1") });
      const { requestPhone, deps } = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, deps));
      expect(r.outcome).toBe("phone_budget_full");
      expect(matchPerson).not.toHaveBeenCalled();
      expect(await contacts()).toHaveLength(0);
      expect((await db.doc("apolloSeen/p1").get()).exists).toBe(false);
      expect((await db.doc("creditUsage/2026-12").get()).data()?.emailSpent ?? 0).toBe(0);
      expect(requestPhone).not.toHaveBeenCalled();
    });

    it("existing LinkedIn-only contact with phoneRequestedAt null hit again → phone requested once, no second match credit", async () => {
      const { client, matchPerson } = fakeApollo({ p1: noEmail("p1") });
      const first = phoneDeps();
      await ingestPerson(lhit("p1"), ctx(client, first.deps));
      // simulate a crash that lost the request
      await db.doc("contacts/apollo-p1").update({ phoneRequestedAt: null });
      const second = phoneDeps();
      const r = await ingestPerson(lhit("p1"), ctx(client, second.deps));
      expect(r.outcome).toBe("duplicate");
      expect(second.requestPhone).toHaveBeenCalledTimes(1);
      expect(matchPerson).toHaveBeenCalledTimes(1);
      expect((await db.doc("creditUsage/2026-12").get()).data()!.emailSpent).toBe(DEFAULT_SETTINGS.creditCost.email);
      // a third hit: claim is set, nothing more
      await ingestPerson(lhit("p1"), ctx(client, second.deps));
      expect(second.requestPhone).toHaveBeenCalledTimes(1);
    });

    it("an e-mail lead never triggers a phone request", async () => {
      const { client } = fakeApollo({ p1: person("p1") });
      const { requestPhone, deps } = phoneDeps();
      await ingestPerson(hit("p1"), ctx(client, deps));
      expect(requestPhone).not.toHaveBeenCalled();
    });
  });
});
