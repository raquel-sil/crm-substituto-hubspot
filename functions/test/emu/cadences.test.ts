import { beforeEach, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  archiveCadenceImpl,
  createCadence,
  createCadenceImpl,
  setDefaultCadenceImpl,
  updateCadenceImpl,
} from "../../src/services/cadences";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);
const sdr = { email: "a@startrh.io", role: "sdr" as const };
const other = { email: "b@startrh.io", role: "sdr" as const };
const master = { email: "master@startrh.io", role: "master" as const };
const email = (o: object = {}) => ({ channel: "email", delayBusinessDays: 0, subject: "Oi {{primeiro_nome}}", body: "Texto", ...o });
const steps1 = [email()];
const steps2 = [email(), { channel: "linkedin_message", delayBusinessDays: 2, body: "Olá" }];

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
});

describe("cadences", () => {
  it("any SDR creates a cadence at version 1", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "  Outbound RH ", steps: steps1 });
    const c = (await db.doc(`cadences/${cadenceId}`).get()).data()!;
    expect(c).toMatchObject({ name: "Outbound RH", createdBy: "a@startrh.io", status: "active", currentVersion: 1 });
    const v = (await db.doc(`cadences/${cadenceId}/versions/1`).get()).data()!;
    expect(v.version).toBe(1);
    expect(v.steps).toHaveLength(1);
  });

  it("rejects empty name and invalid steps", async () => {
    expect(await code(createCadenceImpl(sdr, { name: " ", steps: steps1 }))).toBe("invalid-argument");
    expect(await code(createCadenceImpl(sdr, { name: "x", steps: [] }))).toBe("invalid-argument");
  });

  it("editing steps creates version 2; an enrollment on version 1 keeps pointing to it", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    await db.doc("enrollments/e1").set({ cadenceId, version: 1, status: "active", createdAt: Timestamp.now() });
    const r = await updateCadenceImpl(sdr, { cadenceId, steps: steps2 });
    expect(r.version).toBe(2);
    expect((await db.doc(`cadences/${cadenceId}`).get()).data()!.currentVersion).toBe(2);
    expect((await db.doc(`cadences/${cadenceId}/versions/1`).get()).data()!.steps).toHaveLength(1);
    expect((await db.doc(`cadences/${cadenceId}/versions/2`).get()).data()!.steps).toHaveLength(2);
    expect((await db.doc("enrollments/e1").get()).data()!.version).toBe(1);
  });

  it("update with identical steps keeps currentVersion and only renames", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    const r = await updateCadenceImpl(sdr, { cadenceId, name: "Outro", steps: steps1 });
    expect(r).toEqual({ version: 1, newVersion: false });
    const c = (await db.doc(`cadences/${cadenceId}`).get()).data()!;
    expect(c.currentVersion).toBe(1);
    expect(c.name).toBe("Outro");
    expect((await db.doc(`cadences/${cadenceId}/versions/2`).get()).exists).toBe(false);
    const r2 = await updateCadenceImpl(sdr, { cadenceId, steps: steps2 });
    expect(r2).toEqual({ version: 2, newVersion: true });
  });

  it("archived cadence cannot be edited", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    await archiveCadenceImpl(sdr, { cadenceId });
    expect(await code(updateCadenceImpl(sdr, { cadenceId, name: "X" }))).toBe("failed-precondition");
    expect(await code(updateCadenceImpl(master, { cadenceId, steps: steps2 }))).toBe("failed-precondition");
  });

  it("rename only does not create a version", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    await updateCadenceImpl(sdr, { cadenceId, name: "Novo" });
    const c = (await db.doc(`cadences/${cadenceId}`).get()).data()!;
    expect(c.name).toBe("Novo");
    expect(c.currentVersion).toBe(1);
    expect((await db.doc(`cadences/${cadenceId}/versions/2`).get()).exists).toBe(false);
  });

  it("non-creator SDR gets permission-denied; master may edit and archive", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    expect(await code(updateCadenceImpl(other, { cadenceId, steps: steps2 }))).toBe("permission-denied");
    expect(await code(archiveCadenceImpl(other, { cadenceId }))).toBe("permission-denied");
    expect(await code(updateCadenceImpl(master, { cadenceId, steps: steps2 }))).toBe("ok");
    await archiveCadenceImpl(master, { cadenceId });
    expect((await db.doc(`cadences/${cadenceId}`).get()).data()!.status).toBe("archived");
  });

  it("update of a missing cadence -> not-found; empty patch -> invalid-argument", async () => {
    expect(await code(updateCadenceImpl(master, { cadenceId: "nope", steps: steps1 }))).toBe("not-found");
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    expect(await code(updateCadenceImpl(sdr, { cadenceId }))).toBe("invalid-argument");
  });

  it("setDefaultCadence: master only effect; stores id or null; rejects unknown/archived", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    await setDefaultCadenceImpl({ cadenceId });
    expect((await db.doc("config/settings").get()).data()!.defaultCadenceId).toBe(cadenceId);
    await setDefaultCadenceImpl({ cadenceId: null });
    expect((await db.doc("config/settings").get()).data()!.defaultCadenceId).toBeNull();
    expect(await code(setDefaultCadenceImpl({ cadenceId: "nope" }))).toBe("not-found");
    await archiveCadenceImpl(sdr, { cadenceId });
    expect(await code(setDefaultCadenceImpl({ cadenceId }))).toBe("failed-precondition");
  });

  it("archiving the default cadence clears the default", async () => {
    const { cadenceId } = await createCadenceImpl(sdr, { name: "C", steps: steps1 });
    await setDefaultCadenceImpl({ cadenceId });
    await archiveCadenceImpl(sdr, { cadenceId });
    expect((await db.doc("config/settings").get()).data()!.defaultCadenceId).toBeNull();
  });

  it("wrapper: unauthenticated call is rejected", async () => {
    const run = (createCadence as unknown as { run: (r: unknown) => Promise<unknown> }).run;
    expect(await code(run({ data: { name: "x", steps: steps1 } }))).toBe("unauthenticated");
  });
});
