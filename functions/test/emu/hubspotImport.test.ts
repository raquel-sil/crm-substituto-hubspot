import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  runHubspotImport,
  hubspotDailySyncImpl,
  startHubspotImportImpl,
  processHubspotImportTask,
} from "../../src/jobs/hubspotImport";
import type {
  HubspotClient,
  HubspotEngagement,
  HubspotOwner,
  HubspotRecord,
  RecordPage,
} from "../../src/integrations/hubspot";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");

interface Data {
  owners?: HubspotOwner[];
  companies?: HubspotRecord[];
  contacts?: HubspotRecord[];
  deals?: HubspotRecord[];
  engagements?: Record<string, HubspotEngagement[]>;
  closedStages?: string[];
}
async function* gen<T>(items: T[]) {
  for (const i of items) yield i;
}
/** Serves `items` in pages of `size`; the cursor is the next index. */
const pager = (items: () => HubspotRecord[] | undefined, size: number, sinces: Array<Date | undefined>) =>
  async (after: string | null, since?: Date): Promise<RecordPage> => {
    sinces.push(since);
    const all = items() ?? [];
    const i = after ? Number(after) : 0;
    return { results: all.slice(i, i + size), after: i + size < all.length ? String(i + size) : null };
  };
function fakeClient(d: Data, pageSize = 100) {
  const sinces: Array<Date | undefined> = [];
  const client = {
    listOwners: () => gen(d.owners ?? []),
    companiesPage: pager(() => d.companies, pageSize, sinces),
    contactsPage: pager(() => d.contacts, pageSize, sinces),
    dealsPage: pager(() => d.deals, pageSize, sinces),
    listDealPipelines: async () => d.closedStages ?? ["closedwon", "closedlost"],
    listEngagements: (id: string) => gen(d.engagements?.[id] ?? []),
  } as unknown as HubspotClient;
  return { client, sinces };
}

const company = (id: string, domain: string, owner?: string): HubspotRecord => ({
  id,
  properties: { name: domain, domain, ...(owner ? { hubspot_owner_id: owner } : {}) },
});
const contact = (id: string, p: Record<string, string>): HubspotRecord => ({
  id,
  properties: { country: "Brazil", firstname: "F" + id, associatedcompanyid: "c1", hubspot_owner_id: "o1", ...p },
});
const deal = (id: string, stage: string, companyId = "c1", contactIds = ["k1"]): HubspotRecord => ({
  id,
  properties: { dealname: "Deal " + id, amount: "1000", dealstage: stage, hubspot_owner_id: "o1" },
  associations: {
    companies: { results: [{ id: companyId }] },
    contacts: { results: contactIds.map((x) => ({ id: x })) },
  },
});

const base = (): Data => ({
  owners: [
    { id: "o1", email: "Ana@startrh.io" },
    { id: "o2", email: "outsider@gmail.com" },
  ],
  companies: [company("c1", "acme.com", "o1"), company("c2", "other.com", "o2"), { id: "c3", properties: { name: "NoDomain" } }],
  contacts: [
    contact("k1", { email: "Joe@Acme.com" }),
    contact("k2", { email: "optout@acme.com", hs_email_optout: "true" }),
  ],
  deals: [deal("d1", "qualifiedtobuy"), deal("d2", "closedwon"), deal("d3", "closedlost")],
  engagements: {
    k1: [
      { type: "note", id: "n1", properties: { hs_note_body: "hello", hs_timestamp: "2026-01-02T10:00:00Z" } },
      { type: "call", id: "m1", properties: { hs_call_title: "Call", hs_call_body: "talked", hs_timestamp: "1767225600000" } },
    ],
  },
});

const col = async (p: string) => (await db.collection(p).get()).docs.map((d) => ({ id: d.id, ...d.data() }) as any);

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
});

describe("runHubspotImport full", () => {
  it("creates owners, companies, contacts, deals and history", async () => {
    const { client } = fakeClient(base());
    const r = await runHubspotImport("full", client, NOW);
    expect(r).toEqual({ companies: 2, contacts: 2, deals: 3, dnc: 1, skipped: 1 });

    const ana = (await db.doc("users/ana@startrh.io").get()).data()!;
    expect(ana).toMatchObject({
      uid: null, active: true, inRotation: false, pendingFirstLogin: true, email: "ana@startrh.io",
    });
    expect((await db.doc("users/outsider@gmail.com").get()).exists).toBe(false);

    const acme = (await db.doc("companies/acme.com").get()).data()!;
    expect(acme).toMatchObject({ hubspotId: "c1", ownerEmail: "ana@startrh.io", openDealCount: 1 });
    expect(acme.ownershipAnchorAt.toMillis()).toBe(NOW.getTime());
    expect((await db.doc("companies/other.com").get()).data()!.ownerEmail).toBeNull();

    const contacts = await col("contacts");
    expect(contacts).toHaveLength(2);
    const k1 = contacts.find((c) => c.hubspotId === "k1");
    expect(k1).toMatchObject({ companyDomain: "acme.com", email: "joe@acme.com", ownerEmail: "ana@startrh.io" });
    const deals = await col("deals");
    expect(deals).toHaveLength(3);
    const d1 = deals.find((d) => d.hubspotId === "d1");
    expect(d1).toMatchObject({ companyDomain: "acme.com", contactIds: [k1.id], source: "hubspot", amount: 1000 });
    const hist = await col(`contacts/${k1.id}/history`);
    expect(hist.map((h) => h.type).sort()).toEqual(["call", "note"]);
    expect(hist.find((h) => h.type === "note")).toMatchObject({ body: "hello", hubspotId: "n1" });

    const notes = await col("notifications");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ to: "master@startrh.io", kind: "import_done" });
    expect((await db.doc("system/hubspotSync").get()).data()!.lastSyncAt.toMillis()).toBe(NOW.getTime());
  });

  it("is idempotent", async () => {
    const { client } = fakeClient(base());
    await runHubspotImport("full", client, NOW);
    await runHubspotImport("full", client, NOW);
    expect(await col("companies")).toHaveLength(2);
    expect(await col("contacts")).toHaveLength(2);
    expect(await col("deals")).toHaveLength(3);
    const k1 = (await col("contacts")).find((c) => c.hubspotId === "k1");
    expect(await col(`contacts/${k1.id}/history`)).toHaveLength(2);
    expect(await col("doNotContact")).toHaveLength(1);
  });

  it("opt-out contact writes doNotContact and blocks", async () => {
    const { client } = fakeClient(base());
    await runHubspotImport("full", client, NOW);
    const dnc = (await db.doc("doNotContact/email:optout@acme.com").get()).data()!;
    expect(dnc).toMatchObject({ key: "email:optout@acme.com", reason: "hubspot" });
    const k2 = (await col("contacts")).find((c) => c.hubspotId === "k2");
    expect(k2).toMatchObject({ cadenceBlocked: "nao_contatar", status: "desqualificado" });
  });

  it("merges with an Apollo contact by email and fills only empty fields", async () => {
    await db.doc("contacts/apollo1").set({
      companyDomain: "acme.com", email: "joe@acme.com", firstName: "Joseph", lastName: "", title: "",
      hubspotId: null, ownerEmail: "bob@startrh.io", status: "novo", cadenceBlocked: null, source: "apollo_auto",
    });
    const d = base();
    d.contacts![0].properties.lastname = "Doe";
    d.contacts![0].properties.jobtitle = "CTO";
    await runHubspotImport("full", fakeClient(d).client, NOW);
    const all = await col("contacts");
    expect(all.filter((c) => c.email === "joe@acme.com")).toHaveLength(1);
    expect((await db.doc("contacts/apollo1").get()).data()).toMatchObject({
      hubspotId: "k1", firstName: "Joseph", lastName: "Doe", title: "CTO", ownerEmail: "bob@startrh.io", source: "apollo_auto",
    });
  });

  it("keeps the owner of a company that already has one", async () => {
    await db.doc("companies/acme.com").set({
      domain: "acme.com", name: "Acme", nameLower: "acme", hubspotId: null, ownerEmail: "bob@startrh.io",
      ownershipAnchorAt: Timestamp.fromDate(new Date("2026-11-01T00:00:00Z")), openDealCount: 0,
    });
    await runHubspotImport("full", fakeClient(base()).client, NOW);
    const c = (await db.doc("companies/acme.com").get()).data()!;
    expect(c).toMatchObject({ ownerEmail: "bob@startrh.io", hubspotId: "c1" });
    expect(c.ownershipAnchorAt.toMillis()).toBe(new Date("2026-11-01T00:00:00Z").getTime());
  });

  it("writes import_failed and no lastSyncAt on error", async () => {
    const { client } = fakeClient(base());
    (client as any).contactsPage = async () => {
      throw new Error("boom");
    };
    await expect(runHubspotImport("full", client, NOW)).rejects.toThrow("boom");
    const notes = await col("notifications");
    expect(notes[0]).toMatchObject({ kind: "import_failed", to: "master@startrh.io" });
    expect((await db.doc("system/hubspotSync").get()).exists).toBe(false);
  });
});

describe("ownerless contacts and skipped do-not-contact (C1, C2)", () => {
  it("a contact with no @startrh.io owner gets ownerEmail null, never an empty string", async () => {
    const d = base();
    d.contacts = [contact("k9", { email: "x@other.com", associatedcompanyid: "c2", hubspot_owner_id: "o2" })];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    const k9 = (await col("contacts")).find((c) => c.hubspotId === "k9");
    expect(k9.ownerEmail).toBeNull();
  });

  it("writes doNotContact for opted-out contacts skipped for no company or a duplicate email", async () => {
    const d = base();
    d.contacts = [
      contact("k1", { email: "joe@acme.com" }),
      // no company in HubSpot
      contact("n1", { email: "nocomp@x.com", associatedcompanyid: "", hs_email_optout: "true" }),
      // company without a valid domain (skipped in the companies phase)
      contact("n2", { email: "nodomain@x.com", associatedcompanyid: "c3", hs_email_optout: "true", hs_linkedin_url: "https://www.linkedin.com/in/nodom" }),
      // duplicate email in the same run
      contact("n3", { email: "joe@acme.com", hs_email_optout: "true" }),
    ];
    const r = await runHubspotImport("full", fakeClient(d).client, NOW);
    expect(r.skipped).toBe(4); // c3 company + n1, n2, n3
    const keys = (await col("doNotContact")).map((x) => x.id).sort();
    expect(keys).toEqual(["email:joe@acme.com", "email:nocomp@x.com", "email:nodomain@x.com", "linkedin:nodom"]);
    expect((await col("contacts")).map((c) => c.hubspotId)).toEqual(["k1"]);
  });

  it("a duplicate email in a later run (or import) is skipped but its doNotContact is written", async () => {
    const d = base();
    d.contacts = [contact("k1", { email: "joe@acme.com" })];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    d.contacts = [contact("k8", { email: "joe@acme.com", hs_lead_status: "UNQUALIFIED" })];
    const r = await runHubspotImport("full", fakeClient(d).client, NOW);
    expect(r.skipped).toBe(2); // c3 company + k8
    const k1 = (await col("contacts")).find((c) => c.hubspotId === "k1");
    expect(k1.status).toBe("novo");
    expect((await db.doc("doNotContact/email:joe@acme.com").get()).exists).toBe(true);
  });
});

/** Firestore state without auto ids and server timestamps, for comparing two imports. */
async function snapshot() {
  const contacts = await col("contacts");
  const hsOf = new Map(contacts.map((c) => [c.id, c.hubspotId]));
  const norm = (v: any): any =>
    v instanceof Timestamp ? v.toMillis() : Array.isArray(v) ? v.map(norm)
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)])) : v;
  const byKey = (xs: any[], k: string) => xs.sort((a, b) => String(a[k]).localeCompare(String(b[k])));
  const history: any[] = [];
  for (const c of contacts) {
    for (const h of await col(`contacts/${c.id}/history`)) history.push({ contact: c.hubspotId, ...h });
  }
  return norm({
    users: byKey(await col("users"), "id"),
    companies: byKey(await col("companies"), "id"),
    contacts: byKey(contacts.map(({ id: _id, ...c }) => c), "hubspotId"),
    deals: byKey((await col("deals")).map(({ id: _id, ...x }) => ({ ...x, contactIds: x.contactIds.map((i: string) => hsOf.get(i)) })), "hubspotId"),
    history: history.sort((a, b) => `${a.contact}/${a.id}`.localeCompare(`${b.contact}/${b.id}`)),
    dnc: byKey(await col("doNotContact"), "id"),
    notifications: (await col("notifications")).map((n) => ({ to: n.to, kind: n.kind, message: n.message })),
    sync: (await db.doc("system/hubspotSync").get()).data(),
  });
}

describe("checkpoint and resume (C3)", () => {
  const bigger = (): Data => {
    const d = base();
    d.companies!.push(company("c4", "beta.com", "o1"), company("c5", "gama.com"));
    d.contacts!.push(
      contact("k3", { email: "a3@beta.com", associatedcompanyid: "c4" }),
      contact("k4", { email: "a4@gama.com", associatedcompanyid: "c5", hs_sequences_is_enrolled: "true" }),
      contact("k5", { email: "joe@acme.com", hs_email_optout: "true" }), // duplicate email
      contact("k6", { email: "nocomp@x.com", associatedcompanyid: "", hs_email_optout: "true" }),
    );
    d.deals!.push(deal("d4", "qualifiedtobuy", "c4", ["k3"]));
    d.engagements!.k3 = [{ type: "email", id: "e1", properties: { hs_email_subject: "Oi", hs_timestamp: "2026-02-01T00:00:00Z" } }];
    return d;
  };

  it("small time budget: re-enqueues with the same id and ends in the same state as one run", async () => {
    await runHubspotImport("full", fakeClient(bigger()).client, NOW);
    const single = await snapshot();
    expect(single.contacts.length).toBe(4);

    await fetch(CLEAR_URL, { method: "DELETE" });
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
    const queue: string[] = [];
    const enqueue = async (t: { importId: string }) => void queue.push(t.importId);
    const { importId } = await startHubspotImportImpl("master@startrh.io", enqueue, NOW);
    const { client } = fakeClient(bigger(), 1); // one record per HubSpot page
    let t = 0;
    const opts = { clock: () => (t += 10), budgetMs: 15 }; // about one page per run
    let runs = 0;
    while (queue.length) {
      const id = queue.shift()!;
      expect(id).toBe(importId);
      await processHubspotImportTask(id, client, NOW, opts, enqueue);
      const st = (await db.doc(`hubspotImports/${id}`).get()).data()!;
      if (queue.length) {
        expect(st.status).toBe("running");
        expect(st.heartbeatAt).toBeDefined();
        expect(st.phase).toBeDefined();
      }
      runs++;
      expect(runs).toBeLessThan(200);
    }
    expect(runs).toBeGreaterThan(10);
    const done = (await db.doc(`hubspotImports/${importId}`).get()).data()!;
    expect(done).toMatchObject({ status: "done", counts: { companies: 4, contacts: 4, deals: 4, dnc: 3, skipped: 3 } });
    expect((await db.collection(`hubspotImports/${importId}/contacts`).get()).size).toBe(0);
    expect(await snapshot()).toEqual(single);
  });

  it("history is written after contacts, do-not-contact and sequence blocks", async () => {
    const queue: string[] = [];
    const enqueue = async (t: { importId: string }) => void queue.push(t.importId);
    const { importId } = await startHubspotImportImpl("master@startrh.io", enqueue, NOW);
    const { client } = fakeClient(bigger(), 1);
    let t = 0;
    const opts = { clock: () => (t += 10), budgetMs: 15 };
    let sawHistoryPhase = false;
    while (queue.length) {
      await processHubspotImportTask(queue.shift()!, client, NOW, opts, enqueue);
      const st = (await db.doc(`hubspotImports/${importId}`).get()).data()!;
      if (st.phase === "history" && !sawHistoryPhase) {
        sawHistoryPhase = true;
        const cs = await col("contacts");
        expect(cs).toHaveLength(4);
        expect(cs.find((c) => c.hubspotId === "k4").cadenceBlocked).toBe("hubspot_sequence");
        expect((await db.doc("doNotContact/email:nocomp@x.com").get()).exists).toBe(true);
      }
    }
    expect(sawHistoryPhase).toBe(true);
  });

  it("a failing slice marks the import failed and notifies once", async () => {
    const queue: string[] = [];
    const enqueue = async (t: { importId: string }) => void queue.push(t.importId);
    const { importId } = await startHubspotImportImpl("master@startrh.io", enqueue, NOW);
    const { client } = fakeClient(bigger(), 1);
    let calls = 0;
    const orig = (client as any).contactsPage;
    (client as any).contactsPage = async (...a: unknown[]) => {
      if (++calls === 3) throw new Error("HubSpot request to /crm/v3/objects/contacts failed with HTTP 500");
      return orig(...a);
    };
    let t = 0;
    const opts = { clock: () => (t += 10), budgetMs: 15 };
    while (queue.length) await processHubspotImportTask(queue.shift()!, client, NOW, opts, enqueue);
    expect((await db.doc(`hubspotImports/${importId}`).get()).data()).toMatchObject({ status: "failed" });
    const notes = (await col("notifications")).filter((n) => n.kind === "import_failed");
    expect(notes).toHaveLength(1);
    expect((await db.doc("system/hubspotSync").get()).exists).toBe(false);
  });
});

describe("runHubspotImport rulings", () => {
  it("keeps Brazilian CRM country when HubSpot has none (no location block)", async () => {
    await db.doc("contacts/apollo1").set({
      companyDomain: "acme.com", email: "joe@acme.com", firstName: "Joe", lastName: "", title: "", country: "Brazil",
      hubspotId: null, ownerEmail: "bob@startrh.io", status: "novo", cadenceBlocked: null, source: "apollo_auto",
    });
    const d = base();
    d.contacts = [contact("k1", { email: "joe@acme.com", country: "" })];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    expect((await db.doc("contacts/apollo1").get()).data()).toMatchObject({ cadenceBlocked: null, country: "Brazil" });
  });

  it("new contact owner follows the company CRM owner", async () => {
    await db.doc("companies/acme.com").set({
      domain: "acme.com", name: "Acme", nameLower: "acme", hubspotId: null, ownerEmail: "bob@startrh.io",
      ownershipAnchorAt: Timestamp.fromDate(NOW), openDealCount: 0, allContactsDisqualified: false,
    });
    await runHubspotImport("full", fakeClient(base()).client, NOW);
    const k1 = (await col("contacts")).find((c) => c.hubspotId === "k1");
    expect(k1.ownerEmail).toBe("bob@startrh.io");
  });

  it("closed stages come from the pipelines API", async () => {
    const d = base();
    d.closedStages = ["closedwon", "closedlost", "qualifiedtobuy"];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.openDealCount).toBe(0);
  });

  it("recomputes allContactsDisqualified", async () => {
    const d = base();
    d.contacts = [contact("k2", { email: "optout@acme.com", hs_email_optout: "true" })];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.allContactsDisqualified).toBe(true);
    d.contacts = [contact("k2", { email: "optout@acme.com", hs_email_optout: "true" }), contact("k1", { email: "joe@acme.com" })];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.allContactsDisqualified).toBe(false);
  });

  it("incremental notifies only on failure", async () => {
    await runHubspotImport("incremental", fakeClient(base()).client, NOW);
    expect(await col("notifications")).toHaveLength(0);
    const { client } = fakeClient(base());
    (client as any).listOwners = () => {
      throw new Error("boom");
    };
    await expect(runHubspotImport("incremental", client, NOW)).rejects.toThrow("boom");
    expect((await col("notifications"))[0]).toMatchObject({ kind: "import_failed" });
  });
});

describe("stale import guard", () => {
  const running = (id: string, minutesAgo: number, heartbeatMinutesAgo?: number) =>
    db.doc(`hubspotImports/${id}`).set({
      mode: "full", status: "running", startedBy: "master@startrh.io",
      startedAt: Timestamp.fromMillis(NOW.getTime() - minutesAgo * 60_000),
      ...(heartbeatMinutesAgo === undefined
        ? {}
        : { heartbeatAt: Timestamp.fromMillis(NOW.getTime() - heartbeatMinutesAgo * 60_000) }),
    });

  it("uses the heartbeat: an import started long ago but still beating is not stale", async () => {
    await running("long", 120, 2);
    await expect(startHubspotImportImpl("master@startrh.io", vi.fn(), NOW)).rejects.toMatchObject({
      code: "failed-precondition",
    });
    expect((await db.doc("hubspotImports/long").get()).data()!.status).toBe("running");
    await running("long", 120, 40);
    await startHubspotImportImpl("master@startrh.io", vi.fn().mockResolvedValue(undefined), NOW);
    expect((await db.doc("hubspotImports/long").get()).data()).toMatchObject({ status: "failed", error: "tempo esgotado" });
  });

  it("marks a stale running import failed and notifies masters", async () => {
    await running("old", 40);
    await startHubspotImportImpl("master@startrh.io", vi.fn().mockResolvedValue(undefined), NOW);
    expect((await db.doc("hubspotImports/old").get()).data()).toMatchObject({ status: "failed", error: "tempo esgotado" });
    expect((await col("notifications"))[0]).toMatchObject({ kind: "import_failed", to: "master@startrh.io" });
  });

  it("daily sync skips and start rejects while a fresh import runs", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], hubspotSyncEnabled: true });
    await running("fresh", 5);
    expect(await hubspotDailySyncImpl(fakeClient(base()).client, NOW)).toBeNull();
    expect(await col("companies")).toHaveLength(0);
    await expect(startHubspotImportImpl("master@startrh.io", vi.fn(), NOW)).rejects.toMatchObject({
      code: "failed-precondition",
      message: "Já existe uma importação em andamento",
    });
  });
});

describe("runHubspotImport incremental", () => {
  const seedSync = () =>
    db.doc("system/hubspotSync").set({ lastSyncAt: Timestamp.fromDate(new Date("2026-12-09T03:00:00Z")) });

  it("passes lastSyncAt as since and clears hubspot_sequence only when no longer enrolled", async () => {
    const d = base();
    d.contacts = [
      contact("k1", { email: "joe@acme.com", hs_sequences_is_enrolled: "true" }),
      contact("k3", { email: "us@acme.com", country: "Germany" }),
    ];
    await runHubspotImport("full", fakeClient(d).client, NOW);
    const find = async (h: string) => (await col("contacts")).find((c) => c.hubspotId === h);
    expect((await find("k1")).cadenceBlocked).toBe("hubspot_sequence");
    expect((await find("k3")).cadenceBlocked).toBe("exterior");

    await seedSync();
    d.contacts = [
      contact("k1", { email: "joe@acme.com", hs_sequences_is_enrolled: "false" }),
      contact("k3", { email: "us@acme.com", country: "Germany", hs_sequences_is_enrolled: "false" }),
    ];
    const { client, sinces } = fakeClient(d);
    await runHubspotImport("incremental", client, NOW);
    expect(sinces.every((s) => s?.getTime() === new Date("2026-12-09T03:00:00Z").getTime())).toBe(true);
    expect((await find("k1")).cadenceBlocked).toBeNull();
    expect((await find("k3")).cadenceBlocked).toBe("exterior");
  });

  it("does not clear nao_contatar set in the CRM", async () => {
    const d = base();
    await runHubspotImport("full", fakeClient(d).client, NOW);
    const k1 = (await col("contacts")).find((c) => c.hubspotId === "k1");
    await db.doc(`contacts/${k1.id}`).update({ cadenceBlocked: "nao_contatar" });
    await seedSync();
    await runHubspotImport("incremental", fakeClient(d).client, NOW);
    expect((await db.doc(`contacts/${k1.id}`).get()).data()!.cadenceBlocked).toBe("nao_contatar");
  });

  it("never overwrites an existing contact status with novo", async () => {
    const d = base();
    await runHubspotImport("full", fakeClient(d).client, NOW);
    const k1 = (await col("contacts")).find((c) => c.hubspotId === "k1");
    await db.doc(`contacts/${k1.id}`).update({ status: "em_andamento" });
    await seedSync();
    await runHubspotImport("incremental", fakeClient(d).client, NOW);
    expect((await db.doc(`contacts/${k1.id}`).get()).data()!.status).toBe("em_andamento");
  });
});

describe("daily sync, callable and task", () => {
  it("does nothing when hubspotSyncEnabled is false", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], hubspotSyncEnabled: false });
    const { client } = fakeClient(base());
    const spy = vi.spyOn(client, "listOwners");
    expect(await hubspotDailySyncImpl(client, NOW)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    expect(await col("companies")).toHaveLength(0);
  });

  it("runs incremental when enabled", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], hubspotSyncEnabled: true });
    const r = await hubspotDailySyncImpl(fakeClient(base()).client, NOW);
    expect(r?.companies).toBe(2);
  });

  it("a long daily sync continues in the task queue with its since filter", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], hubspotSyncEnabled: true });
    await db.doc("system/hubspotSync").set({ lastSyncAt: Timestamp.fromDate(new Date("2026-12-09T03:00:00Z")) });
    const queue: string[] = [];
    const enqueue = async (t: { importId: string }) => void queue.push(t.importId);
    const { client, sinces } = fakeClient(base(), 1);
    let t = 0;
    const opts = { clock: () => (t += 10), budgetMs: 15 };
    expect(await hubspotDailySyncImpl(client, NOW, opts, enqueue)).toBeNull();
    expect(queue).toHaveLength(1);
    while (queue.length) await processHubspotImportTask(queue.shift()!, client, NOW, opts, enqueue);
    expect(sinces.length).toBeGreaterThan(3);
    expect(sinces.every((x) => x?.getTime() === new Date("2026-12-09T03:00:00Z").getTime())).toBe(true);
    expect(await col("companies")).toHaveLength(2);
    expect((await db.doc("system/hubspotSync").get()).data()!.lastSyncAt.toMillis()).toBe(NOW.getTime());
    expect(await col("notifications")).toHaveLength(0);
  });

  it("startHubspotImportImpl creates the status doc and enqueues; the task completes it", async () => {
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const { importId } = await startHubspotImportImpl("master@startrh.io", enqueue);
    expect(enqueue).toHaveBeenCalledWith({ importId });
    expect((await db.doc(`hubspotImports/${importId}`).get()).data()).toMatchObject({ status: "queued", mode: "full" });
    await processHubspotImportTask(importId, fakeClient(base()).client, NOW);
    const s = (await db.doc(`hubspotImports/${importId}`).get()).data()!;
    expect(s).toMatchObject({ status: "done", counts: { companies: 2, contacts: 2, deals: 3, dnc: 1, skipped: 1 } });
  });
});
