import { beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  addDoNotContactImpl,
  reassignCompanyImpl,
  updateSdrImpl,
  updateSettingsImpl,
  updateSettings,
  getCreditSummary,
  getCreditSummaryImpl,
} from "../../src/admin/callables";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);

async function seedUser(email: string, o: Record<string, unknown> = {}) {
  await db.doc(`users/${email}`).set({
    email, uid: null, name: email, active: true, inRotation: true, rotationWeight: 1,
    maxActiveLeads: 200, activeLeadCount: 0, channelsConnected: false,
    createdAt: Timestamp.fromDate(NOW), ...o,
  });
}
async function seedContact(id: string, o: Record<string, unknown>) {
  await db.doc(`contacts/${id}`).set({
    companyDomain: "acme.com", email: null, linkedinSlug: null, ownerEmail: "a@startrh.io",
    status: "novo", cadenceBlocked: null, ...o,
  });
}
const count = async (e: string) => (await db.doc(`users/${e}`).get()).data()!.activeLeadCount;

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await seedUser("a@startrh.io", { activeLeadCount: 2 });
  await seedUser("b@startrh.io", { activeLeadCount: 1 });
  await seedUser("off@startrh.io", { active: false });
});

describe("callable wrappers", () => {
  it("SDR calling updateSettings -> permission-denied", async () => {
    const handler = (updateSettings as unknown as { run: (r: unknown) => Promise<unknown> }).run;
    const req = { auth: { uid: "u", token: { email: "a@startrh.io", email_verified: true } }, data: { dailyLeadTarget: 5 } };
    expect(await code(handler(req))).toBe("permission-denied");
  });
});

describe("updateSettingsImpl", () => {
  it("master changes dailyLeadTarget", async () => {
    await updateSettingsImpl({ dailyLeadTarget: 12 });
    expect((await db.doc("config/settings").get()).data()!.dailyLeadTarget).toBe(12);
    expect((await db.doc("config/settings").get()).data()!.masterEmails).toEqual(["master@startrh.io"]);
  });
  it("rejects allowedDomain, unknown keys and bad values", async () => {
    expect(await code(updateSettingsImpl({ allowedDomain: "x.com" }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ foo: 1 } as never))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ masterEmails: [] }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ masterEmails: ["x@gmail.com"] }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ dailyLeadTarget: -1 }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ ownershipDays: 0 }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ creditWarnRatio: 0 }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ phoneReserve: 5000 }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ creditCost: { email: 1 } } as never))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ apolloCriteria: { personTitles: [] } } as never))).toBe("invalid-argument");
  });
  it("validates phase 2 settings and replaces limits/businessHours whole", async () => {
    const lim = { ...DEFAULT_SETTINGS.limits };
    expect(await code(updateSettingsImpl({ limits: { ...lim, invitesPerDay: 0 } }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ limits: { ...lim, emailsPerDay: 1.5 } }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ limits: { ...lim, minSpacingSeconds: 500, maxSpacingSeconds: 400 } }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ limits: { invitesPerDay: 5 } } as never))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ businessHours: { start: "18:00", end: "09:00" } }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ businessHours: { start: "9:00", end: "18:00" } }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ businessHours: { start: "09:00", end: "25:00" } }))).toBe("invalid-argument");
    for (const k of ["connectionWaitBusinessDays", "oooPauseDays", "oooMaxResumes", "replyEscalationBusinessHours", "botClickMinSeconds", "unipileAccountCap"]) {
      expect(await code(updateSettingsImpl({ [k]: 0 } as never))).toBe("invalid-argument");
    }
    expect(await code(updateSettingsImpl({ geminiModel: "" }))).toBe("invalid-argument");
    expect(await code(updateSettingsImpl({ defaultCadenceId: 5 } as never))).toBe("invalid-argument");
    await updateSettingsImpl({
      limits: { ...lim, invitesPerDay: 10 },
      businessHours: { start: "08:30", end: "17:00" },
      defaultCadenceId: "cad1",
      oooMaxResumes: 3,
      geminiModel: "gemini-x",
    });
    const d = (await db.doc("config/settings").get()).data()!;
    expect(d.limits).toEqual({ ...lim, invitesPerDay: 10 });
    expect(d.businessHours).toEqual({ start: "08:30", end: "17:00" });
    expect(d.defaultCadenceId).toBe("cad1");
    await updateSettingsImpl({ defaultCadenceId: null });
    expect((await db.doc("config/settings").get()).data()!.defaultCadenceId).toBeNull();
  });
  it("defaultRotationWeight is an integer 1..10 and defaultMaxActiveLeads an integer >= 1 (as updateSdr)", async () => {
    for (const v of [0, 11, 1.5, NaN, "3"]) {
      expect(await code(updateSettingsImpl({ defaultRotationWeight: v as never }))).toBe("invalid-argument");
    }
    for (const v of [0, -1, 2.5, NaN, null]) {
      expect(await code(updateSettingsImpl({ defaultMaxActiveLeads: v as never }))).toBe("invalid-argument");
    }
    await updateSettingsImpl({ defaultRotationWeight: 10, defaultMaxActiveLeads: 1 });
    const d = (await db.doc("config/settings").get()).data()!;
    expect(d).toMatchObject({ defaultRotationWeight: 10, defaultMaxActiveLeads: 1 });
  });
  it("lowercases masterEmails and replaces nested whole", async () => {
    await updateSettingsImpl({ masterEmails: ["Boss@StartRH.io"], creditCost: { email: 2, phone: 9 } });
    const d = (await db.doc("config/settings").get()).data()!;
    expect(d.masterEmails).toEqual(["boss@startrh.io"]);
    expect(d.creditCost).toEqual({ email: 2, phone: 9 });
  });
});

describe("updateSdrImpl", () => {
  it("updates fields and validates", async () => {
    await updateSdrImpl({ email: "A@startrh.io", rotationWeight: 3, active: false });
    const d = (await db.doc("users/a@startrh.io").get()).data()!;
    expect(d.rotationWeight).toBe(3);
    expect(d.active).toBe(false);
    expect(await code(updateSdrImpl({ email: "a@startrh.io", rotationWeight: 11 }))).toBe("invalid-argument");
    expect(await code(updateSdrImpl({ email: "a@startrh.io", rotationWeight: 1.5 }))).toBe("invalid-argument");
    expect(await code(updateSdrImpl({ email: "a@startrh.io", maxActiveLeads: 0 }))).toBe("invalid-argument");
    expect(await code(updateSdrImpl({ email: "zz@startrh.io", active: true }))).toBe("not-found");
  });
  it("setting inRotation clears pendingFirstLogin", async () => {
    await seedUser("p@startrh.io", { inRotation: false, pendingFirstLogin: true });
    await updateSdrImpl({ email: "p@startrh.io", rotationWeight: 2 });
    expect((await db.doc("users/p@startrh.io").get()).data()!.pendingFirstLogin).toBe(true);
    await updateSdrImpl({ email: "p@startrh.io", inRotation: false });
    const d = (await db.doc("users/p@startrh.io").get()).data()!;
    expect(d.inRotation).toBe(false);
    expect(d.pendingFirstLogin).toBeUndefined();
  });
});

describe("reassignCompanyImpl", () => {
  beforeEach(async () => {
    await db.doc("companies/acme.com").set({ domain: "acme.com", ownerEmail: "a@startrh.io", ownershipAnchorAt: null });
    await seedContact("c1", {});
    await seedContact("c2", {});
    await seedContact("c3", { status: "desqualificado" });
  });
  it("moves company and non-disqualified contacts, adjusting counters", async () => {
    await reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: "B@startrh.io" }, NOW);
    const co = (await db.doc("companies/acme.com").get()).data()!;
    expect(co.ownerEmail).toBe("b@startrh.io");
    expect(co.ownershipAnchorAt.toDate()).toEqual(NOW);
    expect((await db.doc("contacts/c1").get()).data()!.ownerEmail).toBe("b@startrh.io");
    expect((await db.doc("contacts/c2").get()).data()!.ownerEmail).toBe("b@startrh.io");
    expect((await db.doc("contacts/c3").get()).data()!.ownerEmail).toBe("a@startrh.io");
    expect(await count("a@startrh.io")).toBe(0);
    expect(await count("b@startrh.io")).toBe(3);
  });
  it("null releases the company and its contacts; they leave the old owner's count", async () => {
    await reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: null }, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.ownerEmail).toBeNull();
    expect((await db.doc("contacts/c1").get()).data()!.ownerEmail).toBeNull();
    expect(await count("a@startrh.io")).toBe(0);
  });
  it("a released company reassigned later only adds to the new owner", async () => {
    await reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: null }, NOW);
    await reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: "b@startrh.io" }, NOW);
    expect(await count("a@startrh.io")).toBe(0);
    expect(await count("b@startrh.io")).toBe(3);
  });
  it("rejects inactive/unknown owner and unknown company", async () => {
    expect(await code(reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: "off@startrh.io" }, NOW))).toBe("failed-precondition");
    expect(await code(reassignCompanyImpl({ domain: "acme.com", newOwnerEmail: "zz@startrh.io" }, NOW))).toBe("not-found");
    expect(await code(reassignCompanyImpl({ domain: "nope.com", newOwnerEmail: "b@startrh.io" }, NOW))).toBe("not-found");
  });
});

describe("ownerless HubSpot data (C1)", () => {
  beforeEach(async () => {
    await seedUser("ana@startrh.io", { activeLeadCount: 0 });
    await db.doc("companies/hs.com").set({ domain: "hs.com", ownerEmail: "ana@startrh.io", source: "hubspot", ownershipAnchorAt: null });
    await seedContact("h1", { companyDomain: "hs.com", ownerEmail: null, source: "hubspot", email: "h1@hs.com" });
    await seedContact("h2", { companyDomain: "hs.com", ownerEmail: "", source: "hubspot", email: "h2@hs.com" });
    await seedContact("h3", { companyDomain: "hs.com", ownerEmail: "ana@startrh.io", source: "hubspot", email: "h3@hs.com" });
    await seedContact("h4", { companyDomain: "hs.com", ownerEmail: "ghost@startrh.io", email: "h4@hs.com" });
  });
  it("Reatribuir succeeds and never drives a counter negative", async () => {
    await reassignCompanyImpl({ domain: "hs.com", newOwnerEmail: "b@startrh.io" }, NOW);
    for (const id of ["h1", "h2", "h3", "h4"]) {
      expect((await db.doc(`contacts/${id}`).get()).data()!.ownerEmail).toBe("b@startrh.io");
    }
    expect(await count("ana@startrh.io")).toBe(0);
    expect(await count("b@startrh.io")).toBe(2); // 1 + h4 (HubSpot contacts are not counted)
    expect((await db.doc("users/ghost@startrh.io").get()).exists).toBe(false);
    await reassignCompanyImpl({ domain: "hs.com", newOwnerEmail: null }, NOW);
    expect(await count("b@startrh.io")).toBe(1);
  });
  it("Não contatar succeeds on ownerless and unknown-owner contacts", async () => {
    await addDoNotContactImpl({ email: "h1@hs.com", reason: "negativa" }, NOW);
    await addDoNotContactImpl({ email: "h3@hs.com", reason: "negativa" }, NOW);
    await addDoNotContactImpl({ email: "h4@hs.com", reason: "negativa" }, NOW);
    for (const id of ["h1", "h3", "h4"]) {
      expect((await db.doc(`contacts/${id}`).get()).data()!.cadenceBlocked).toBe("nao_contatar");
    }
    expect(await count("ana@startrh.io")).toBe(0);
    expect((await db.doc("users/ghost@startrh.io").get()).exists).toBe(false);
  });
});

describe("addDoNotContactImpl", () => {
  beforeEach(async () => {
    await db.doc("companies/acme.com").set({ domain: "acme.com", ownerEmail: "a@startrh.io", allContactsDisqualified: false });
  });
  it("writes keys and blocks matching contacts", async () => {
    await seedContact("c1", { email: "x@acme.com" });
    await seedContact("c2", { linkedinSlug: "xx" });
    await seedContact("c3", { email: "other@acme.com" });
    await addDoNotContactImpl({ email: "X@Acme.com", linkedinUrl: "https://www.linkedin.com/in/XX/", reason: "negativa" }, NOW);
    expect((await db.doc("doNotContact/email:x@acme.com").get()).data()!.reason).toBe("negativa");
    expect((await db.doc("doNotContact/linkedin:xx").get()).exists).toBe(true);
    for (const id of ["c1", "c2"]) {
      const c = (await db.doc(`contacts/${id}`).get()).data()!;
      expect(c.cadenceBlocked).toBe("nao_contatar");
      expect(c.status).toBe("desqualificado");
    }
    expect((await db.doc("contacts/c3").get()).data()!.status).toBe("novo");
    expect(await count("a@startrh.io")).toBe(0);
  });
  it("does not decrement for a contact in a company its owner no longer owns", async () => {
    await db.doc("companies/acme.com").update({ ownerEmail: null });
    await seedContact("c1", { email: "x@acme.com" });
    await addDoNotContactImpl({ email: "x@acme.com", reason: "negativa" }, NOW);
    expect(await count("a@startrh.io")).toBe(2);
  });
  it("recomputes allContactsDisqualified for the touched company", async () => {
    await seedContact("c1", { email: "x@acme.com" });
    await seedContact("c2", { email: "y@acme.com" });
    await addDoNotContactImpl({ email: "x@acme.com", reason: "negativa" }, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.allContactsDisqualified).toBe(false);
    await addDoNotContactImpl({ email: "y@acme.com", reason: "negativa" }, NOW);
    expect((await db.doc("companies/acme.com").get()).data()!.allContactsDisqualified).toBe(true);
  });
  it("requires an identifier and valid reason", async () => {
    expect(await code(addDoNotContactImpl({ reason: "negativa" }, NOW))).toBe("invalid-argument");
    expect(await code(addDoNotContactImpl({ email: "a@b.com", reason: "zzz" as never }, NOW))).toBe("invalid-argument");
  });
});

describe("getCreditSummary", () => {
  it("returns the email budget left this month for any signed-in user", async () => {
    await db.doc("creditUsage/2026-12").set({ month: "2026-12", emailSpent: 800, phoneSpent: 0, warned80: false, warned100: false });
    expect(await getCreditSummaryImpl(NOW)).toEqual({ month: "2026-12", emailRemaining: 50, emailCost: 1 });
    const handler = (getCreditSummary as unknown as { run: (r: unknown) => Promise<unknown> }).run;
    const sdr = { auth: { uid: "u", token: { email: "a@startrh.io", email_verified: true } }, data: null };
    expect(await handler(sdr)).toMatchObject({ emailRemaining: expect.any(Number) });
    expect(await code(handler({ data: null }))).toBe("unauthenticated");
  });
  it("without usage the whole email budget is left", async () => {
    expect((await getCreditSummaryImpl(NOW)).emailRemaining).toBe(850);
  });
});
