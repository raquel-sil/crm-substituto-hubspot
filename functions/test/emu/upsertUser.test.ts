import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { upsertUserOnSignIn } from "../../src/auth/blocking";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
});

describe("upsertUserOnSignIn", () => {
  it("creates new user with defaults and returns role", async () => {
    const role = await upsertUserOnSignIn("Ana@StartRH.io", "uid1", "Ana", DEFAULT_SETTINGS);
    expect(role).toBe("sdr");
    const d = (await db.doc("users/ana@startrh.io").get()).data()!;
    expect(d).toMatchObject({
      email: "ana@startrh.io", uid: "uid1", name: "Ana", active: true, inRotation: true,
      rotationWeight: 1, maxActiveLeads: 200, channelsConnected: false, activeLeadCount: 0,
    });
  });
  it("keeps existing fields on re-login", async () => {
    await db.doc("users/ana@startrh.io").set({ email: "ana@startrh.io", uid: null, name: "", active: false, rotationWeight: 5 });
    await upsertUserOnSignIn("ana@startrh.io", "uid1", "Ana", DEFAULT_SETTINGS);
    const d = (await db.doc("users/ana@startrh.io").get()).data()!;
    expect(d).toMatchObject({ uid: "uid1", name: "Ana", active: false, rotationWeight: 5 });
  });
  it("first sign-in of a pending placeholder puts the user in rotation once and clears the flag", async () => {
    await db.doc("users/ana@startrh.io").set({
      email: "ana@startrh.io", uid: null, name: "", active: true, inRotation: false, pendingFirstLogin: true,
    });
    await upsertUserOnSignIn("ana@startrh.io", "uid1", "Ana", DEFAULT_SETTINGS);
    const d = (await db.doc("users/ana@startrh.io").get()).data()!;
    expect(d.inRotation).toBe(true);
    expect(d.pendingFirstLogin).toBeUndefined();
    await db.doc("users/ana@startrh.io").update({ inRotation: false });
    await upsertUserOnSignIn("ana@startrh.io", "uid1", "Ana", DEFAULT_SETTINGS);
    expect((await db.doc("users/ana@startrh.io").get()).data()!.inRotation).toBe(false);
  });
  it("a uid-null user without pendingFirstLogin is not flipped (master took them out)", async () => {
    await db.doc("users/ana@startrh.io").set({ email: "ana@startrh.io", uid: null, name: "", active: true, inRotation: false });
    await upsertUserOnSignIn("ana@startrh.io", "uid1", "Ana", DEFAULT_SETTINGS);
    expect((await db.doc("users/ana@startrh.io").get()).data()!.inRotation).toBe(false);
  });
  it("master role; a new master stays out of rotation", async () => {
    expect(await upsertUserOnSignIn("comercial@startrh.io", "u", "C", DEFAULT_SETTINGS)).toBe("master");
    expect((await db.doc("users/comercial@startrh.io").get()).data()!.inRotation).toBe(false);
  });
  it("a pending placeholder that is a master stays out of rotation", async () => {
    await db.doc("users/comercial@startrh.io").set({
      email: "comercial@startrh.io", uid: null, name: "", active: true, inRotation: false, pendingFirstLogin: true,
    });
    await upsertUserOnSignIn("comercial@startrh.io", "u", "C", DEFAULT_SETTINGS);
    const d = (await db.doc("users/comercial@startrh.io").get()).data()!;
    expect(d.inRotation).toBe(false);
    expect(d.pendingFirstLogin).toBeUndefined();
  });
});
