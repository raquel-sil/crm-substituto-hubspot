import { beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { releaseExpiredOwnershipImpl } from "../../src/jobs/releaseOwnership";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");
const daysAgo = (n: number) => Timestamp.fromMillis(NOW.getTime() - n * 86_400_000);

const company = (domain: string, o: Record<string, unknown>) =>
  db.doc(`companies/${domain}`).set({
    domain, ownerEmail: "a@startrh.io", ownershipAnchorAt: daysAgo(10),
    activeCadenceCount: 0, openDealCount: 0, allContactsDisqualified: false, ...o,
  });

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set(DEFAULT_SETTINGS);
});

describe("releaseExpiredOwnershipImpl", () => {
  it("releases the 91-day company, keeps the 10-day one", async () => {
    await company("old.com", { ownershipAnchorAt: daysAgo(91) });
    await company("new.com", {});
    await company("free.com", { ownerEmail: null, ownershipAnchorAt: daysAgo(200) });
    const n = await releaseExpiredOwnershipImpl(NOW, 1);
    expect(n).toBe(1);
    expect((await db.doc("companies/old.com").get()).data()!.ownerEmail).toBeNull();
    expect((await db.doc("companies/new.com").get()).data()!.ownerEmail).toBe("a@startrh.io");
  });
  it("paginates", async () => {
    for (let i = 0; i < 5; i++) await company(`o${i}.com`, { ownershipAnchorAt: daysAgo(100) });
    await company("keep.com", {});
    expect(await releaseExpiredOwnershipImpl(NOW, 2)).toBe(5);
  });
});

describe("activeLeadCount on release and recount", () => {
  const user = (email: string, activeLeadCount: number) =>
    db.doc(`users/${email}`).set({ email, active: true, inRotation: true, activeLeadCount });
  const contact = (id: string, o: Record<string, unknown>) =>
    db.doc(`contacts/${id}`).set({ companyDomain: "old.com", ownerEmail: "a@startrh.io", status: "novo", source: "apollo_auto", ...o });

  it("release sets updatedAt and the daily recount rewrites every counter from the data", async () => {
    await user("a@startrh.io", 7);
    await user("b@startrh.io", -3);
    await user("idle@startrh.io", 4);
    await company("old.com", { ownershipAnchorAt: daysAgo(91) });
    await company("keep.com", {});
    await company("bee.com", { ownerEmail: "b@startrh.io" });
    await contact("k1", {}); // released company: no longer counted
    await contact("k2", { companyDomain: "keep.com" });
    await contact("k3", { companyDomain: "keep.com", status: "desqualificado" });
    await contact("k4", { companyDomain: "keep.com", source: "hubspot" });
    await contact("k5", { companyDomain: "bee.com" }); // a owns the contact, b owns the company
    await contact("k6", { companyDomain: "bee.com", ownerEmail: "b@startrh.io" });
    await contact("k7", { companyDomain: "bee.com", ownerEmail: null, source: "hubspot" });

    expect(await releaseExpiredOwnershipImpl(NOW, 2)).toBe(1);
    const old = (await db.doc("companies/old.com").get()).data()!;
    expect(old.ownerEmail).toBeNull();
    expect(old.updatedAt.toMillis()).toBe(NOW.getTime());
    const n = async (e: string) => (await db.doc(`users/${e}`).get()).data()!.activeLeadCount;
    expect(await n("a@startrh.io")).toBe(1);
    expect(await n("b@startrh.io")).toBe(1);
    expect(await n("idle@startrh.io")).toBe(0);
  });

  it("releasing decrements the old owner right away (recount agrees)", async () => {
    await user("a@startrh.io", 2);
    await company("old.com", { ownershipAnchorAt: daysAgo(91) });
    await contact("k1", {});
    await contact("k2", {});
    await releaseExpiredOwnershipImpl(NOW);
    expect((await db.doc("users/a@startrh.io").get()).data()!.activeLeadCount).toBe(0);
  });
});
