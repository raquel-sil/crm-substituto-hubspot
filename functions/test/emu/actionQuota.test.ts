import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "../../src/services/firestore";
import { reserveAction } from "../../src/services/actionQuota";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const ACC = "acc1";

async function seedAccount(accountId = ACC) {
  await db.doc(`unipileAccounts/${accountId}`).set({
    accountId,
    ownerEmail: "a@startrh.io",
    provider: "LINKEDIN",
    status: "ok",
    providerUserId: null,
    displayName: "A",
    nextActionAt: null,
    updatedAt: Timestamp.now(),
  });
}

async function seedSettings(limits: Partial<typeof DEFAULT_SETTINGS.limits> = {}) {
  await db.doc("config/settings").set({
    ...DEFAULT_SETTINGS,
    limits: { ...DEFAULT_SETTINGS.limits, ...limits },
  });
}

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await seedSettings();
  await seedAccount();
});

describe("reserveAction", () => {
  it("denies the 16th invite of the day with retryAt on the next business day at 09:00", async () => {
    // Thursday 2026-12-10 12:00 local (15:00Z)
    const base = new Date("2026-12-10T15:00:00Z").getTime();
    for (let i = 0; i < 15; i++) {
      const r = await reserveAction(ACC, "invite", new Date(base + i * 10 * 60_000), () => 0);
      expect(r.allowed).toBe(true);
    }
    const r = await reserveAction(ACC, "invite", new Date(base + 15 * 10 * 60_000), () => 0);
    expect(r).toEqual({ allowed: false, retryAt: new Date("2026-12-11T12:00:00Z") });
  }, 60_000);

  it("on a Friday the next business day is Monday", async () => {
    await seedSettings({ invitesPerDay: 1 });
    const now = new Date("2026-12-11T15:00:00Z");
    expect((await reserveAction(ACC, "invite", now, () => 0)).allowed).toBe(true);
    const r = await reserveAction(ACC, "invite", new Date(now.getTime() + 600_000), () => 0);
    expect(r).toEqual({ allowed: false, retryAt: new Date("2026-12-14T12:00:00Z") });
  });

  it("denies the 81st invite of the week with retryAt on Monday at 09:00", async () => {
    // Wednesday 2026-12-09 = ISO week 2026-W50
    await db.doc(`accountUsage/${ACC}_2026-W50`).set({ invite: 80 });
    const r = await reserveAction(ACC, "invite", new Date("2026-12-09T15:00:00Z"), () => 0);
    expect(r).toEqual({ allowed: false, retryAt: new Date("2026-12-14T12:00:00Z") });
  });

  it("computes the day key in the settings timezone, not UTC", async () => {
    // 2026-12-10T01:00Z is still 2026-12-09 22:00 in Sao Paulo
    await reserveAction(ACC, "message", new Date("2026-12-10T01:00:00Z"), () => 0);
    const doc = await db.doc(`accountUsage/${ACC}_2026-12-09`).get();
    expect(doc.data()?.message).toBe(1);
  });

  it("two concurrent reservations on the same account: one passes, the other is spaced out", async () => {
    const now = new Date("2026-12-10T15:00:00Z");
    const results = await Promise.all([
      reserveAction(ACC, "email", now),
      reserveAction(ACC, "email", now),
    ]);
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
    const denied = results.find((r) => !r.allowed) as { allowed: false; retryAt: Date };
    const acc = await db.doc(`unipileAccounts/${ACC}`).get();
    expect(denied.retryAt.getTime()).toBe((acc.data()!.nextActionAt as Timestamp).toMillis());
    expect(denied.retryAt.getTime()).toBeGreaterThanOrEqual(now.getTime() + 120_000);
    expect(denied.retryAt.getTime()).toBeLessThanOrEqual(now.getTime() + 480_000);
  });

  it("concurrent reservations never exceed the daily cap", async () => {
    await seedSettings({ minSpacingSeconds: 0, maxSpacingSeconds: 0 });
    const now = new Date("2026-12-10T15:00:00Z");
    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserveAction(ACC, "invite", now)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(15);
    const doc = await db.doc(`accountUsage/${ACC}_2026-12-10`).get();
    expect(doc.data()?.invite).toBe(15);
  }, 60_000);

  it("spacing denial late in the day returns the next business opening, not an out-of-hours time", async () => {
    // Thursday 17:58 local; spacing 480s -> nextActionAt 18:06 (outside the window)
    const now = new Date("2026-12-10T20:58:00Z");
    expect((await reserveAction(ACC, "email", now, () => 0.999)).allowed).toBe(true);
    const r = await reserveAction(ACC, "email", new Date(now.getTime() + 60_000));
    expect(r).toEqual({ allowed: false, retryAt: new Date("2026-12-11T12:00:00Z") });
  });

  it("denies with retryAt = now + 1h when the account does not exist", async () => {
    const now = new Date("2026-12-10T15:00:00Z");
    const r = await reserveAction("ghost", "invite", now);
    expect(r).toEqual({ allowed: false, retryAt: new Date("2026-12-10T16:00:00Z") });
  });
});
