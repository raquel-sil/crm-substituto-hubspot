import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  enrollContact,
  enrollContactImpl,
  pauseEnrollment,
  pauseEnrollmentImpl,
  resumeEnrollment,
  stopEnrollment,
  stopEnrollmentImpl,
} from "../../src/services/enrollment";
import { autoEnrollContact } from "../../src/triggers/onContactCreated";
import { enqueueStep, setStepEnqueue } from "../../src/jobs/stepQueue";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
// Thursday 2026-12-10 12:00 in Sao Paulo (inside business hours)
const NOW = new Date("2026-12-10T15:00:00Z");
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);
const sdr = { email: "a@startrh.io", role: "sdr" as const };
const other = { email: "b@startrh.io", role: "sdr" as const };
const master = { email: "master@startrh.io", role: "master" as const };
const enqueue = vi.fn(async (_p: unknown, _o: { scheduleTime: Date }) => {});

const emailStep = { channel: "email", delayBusinessDays: 0, subject: "Oi", body: "Texto" };
const liStep = { channel: "linkedin_message", delayBusinessDays: 1, body: "Olá" };

async function cadence(id: string, steps: object[], status = "active") {
  await db.doc(`cadences/${id}`).set({ name: `Cad ${id}`, createdBy: "a@startrh.io", status, currentVersion: 1 });
  await db.doc(`cadences/${id}/versions/1`).set({ version: 1, steps });
}
const contact = (id: string, o: Record<string, unknown> = {}) =>
  db.doc(`contacts/${id}`).set({
    companyDomain: "acme.com", ownerEmail: "a@startrh.io", status: "novo", cadenceBlocked: null,
    source: "apollo_auto", email: `${id}@acme.com`, linkedinSlug: null, activeEnrollmentId: null, ...o,
  });
const data = async (path: string) => (await db.doc(path).get()).data()!;

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  enqueue.mockClear();
  setStepEnqueue(enqueue);
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await db.doc("companies/acme.com").set({
    domain: "acme.com", ownerEmail: "a@startrh.io", activeCadenceCount: 0,
    ownershipAnchorAt: Timestamp.fromDate(new Date("2026-12-01T00:00:00Z")),
  });
  await cadence("cad1", [emailStep, liStep]);
  await contact("c1");
});

describe("enrollContact", () => {
  it("enrolls: active enrollment, counters, queue, nextRunAt", async () => {
    const r = await enrollContact("c1", "cad1", "a@startrh.io", NOW);
    expect("enrollmentId" in r).toBe(true);
    const id = (r as { enrollmentId: string }).enrollmentId;
    const e = await data(`enrollments/${id}`);
    expect(e).toMatchObject({
      contactId: "c1", companyDomain: "acme.com", ownerEmail: "a@startrh.io", cadenceId: "cad1",
      cadenceName: "Cad cad1", version: 1, stepIndex: 0, status: "active", pauseReason: null,
      resumeAt: null, oooResumes: 0, endReason: null, enrolledBy: "a@startrh.io",
    });
    expect(e.nextRunAt.toDate().getTime()).toBe(NOW.getTime());
    expect((await data("contacts/c1")).activeEnrollmentId).toBe(id);
    expect((await data("companies/acme.com")).activeCadenceCount).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: id, stepIndex: 0, attempt: 0 }, { scheduleTime: NOW });
  });

  it("refuses blocked, disqualified, dnc, no owner, second enrollment, archived", async () => {
    await contact("b", { cadenceBlocked: "exterior" });
    await contact("d", { status: "desqualificado" });
    await contact("n", { ownerEmail: null });
    await contact("x", { email: "x@acme.com" });
    await db.doc("doNotContact/email:x@acme.com").set({ key: "email:x@acme.com" });
    await cadence("old", [emailStep], "archived");
    expect(await enrollContact("b", "cad1", "a@startrh.io", NOW)).toEqual({ refused: "blocked" });
    expect(await enrollContact("d", "cad1", "a@startrh.io", NOW)).toEqual({ refused: "disqualified" });
    expect(await enrollContact("x", "cad1", "a@startrh.io", NOW)).toEqual({ refused: "dnc" });
    expect(await enrollContact("n", "cad1", "a@startrh.io", NOW)).toEqual({ refused: "no_owner" });
    expect(await enrollContact("c1", "old", "a@startrh.io", NOW)).toEqual({ refused: "archived_cadence" });
    await enrollContact("c1", "cad1", "a@startrh.io", NOW);
    expect(await enrollContact("c1", "cad1", "a@startrh.io", NOW)).toEqual({ refused: "already_enrolled" });
    expect((await data("companies/acme.com")).activeCadenceCount).toBe(1);
  });

  it("refuses a cadence whose send steps are all of channels the contact lacks", async () => {
    await cadence("mail", [emailStep, { channel: "call", delayBusinessDays: 1, body: "" }]);
    await cadence("li", [liStep]);
    await contact("noemail", { email: null, linkedinSlug: "fulano" });
    await contact("noli");
    expect(await enrollContact("noemail", "mail", "a@startrh.io", NOW)).toEqual({ refused: "no_channel_for_cadence" });
    expect(await enrollContact("noli", "li", "a@startrh.io", NOW)).toEqual({ refused: "no_channel_for_cadence" });
    expect("enrollmentId" in (await enrollContact("noemail", "cad1", "a@startrh.io", NOW))).toBe(true);
  });

  it("delays step 0 by business days", async () => {
    await cadence("late", [{ ...emailStep, delayBusinessDays: 2 }]);
    const r = (await enrollContact("c1", "late", "a@startrh.io", NOW)) as { enrollmentId: string };
    const e = await data(`enrollments/${r.enrollmentId}`);
    expect(e.nextRunAt.toDate().toISOString()).toBe("2026-12-14T15:00:00.000Z"); // Mon
  });
});

describe("enrollContactImpl permissions", () => {
  it("non-owner SDR is denied, owner and master allowed", async () => {
    expect(await code(enrollContactImpl(other, { contactId: "c1", cadenceId: "cad1" }, NOW))).toBe("permission-denied");
    const r = await enrollContactImpl(sdr, { contactId: "c1", cadenceId: "cad1" }, NOW);
    expect(r).toHaveProperty("enrollmentId");
    await contact("c2");
    expect(await enrollContactImpl(master, { contactId: "c2", cadenceId: "cad1" }, NOW)).toHaveProperty("enrollmentId");
  });
});

describe("pause / resume / stop", () => {
  let id: string;
  beforeEach(async () => {
    id = ((await enrollContact("c1", "cad1", "a@startrh.io", NOW)) as { enrollmentId: string }).enrollmentId;
    enqueue.mockClear();
  });
  const interactions = async () => (await db.collection("interactions").get()).docs.map((d) => d.data());

  it("pause sets fields, records an interaction, is idempotent", async () => {
    const resumeAt = Timestamp.fromDate(new Date("2026-12-20T12:00:00Z"));
    await pauseEnrollment(id, "ausencia", "a@startrh.io", NOW, resumeAt);
    const e = await data(`enrollments/${id}`);
    expect(e).toMatchObject({ status: "paused", pauseReason: "ausencia", nextRunAt: null });
    expect(e.resumeAt.toMillis()).toBe(resumeAt.toMillis());
    await pauseEnrollment(id, "manual", "a@startrh.io", NOW);
    expect((await data(`enrollments/${id}`)).pauseReason).toBe("ausencia");
    const list = await interactions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      kind: "cadence_paused", channel: "system", contactId: "c1", companyDomain: "acme.com",
      ownerEmail: "a@startrh.io", enrollmentId: id, description: "Cadência Cad cad1 pausada",
      weak: false, suspectedBot: false,
    });
    expect((await data("companies/acme.com")).activeCadenceCount).toBe(1);
  });

  it("resume re-enqueues the current step at the next business moment", async () => {
    await pauseEnrollment(id, "manual", "a@startrh.io", NOW);
    const saturday = new Date("2026-12-12T15:00:00Z");
    await resumeEnrollment(id, "a@startrh.io", saturday);
    const e = await data(`enrollments/${id}`);
    expect(e).toMatchObject({ status: "active", pauseReason: null, resumeAt: null, stepIndex: 0 });
    const monday = new Date("2026-12-14T12:00:00Z"); // 09:00 Sao Paulo (window opening)
    expect(e.nextRunAt.toDate().getTime()).toBe(monday.getTime());
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: id, stepIndex: 0, attempt: 0 }, { scheduleTime: monday });
    const kinds = (await interactions()).map((i) => i.kind).sort();
    expect(kinds).toEqual(["cadence_paused", "cadence_resumed"]);
    await resumeEnrollment(id, "a@startrh.io", saturday); // no-op
    expect(await interactions()).toHaveLength(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("stop clears the contact, decrements the counter, moves the anchor; second stop is a no-op", async () => {
    await stopEnrollment(id, "manual", "a@startrh.io", NOW);
    expect(await data(`enrollments/${id}`)).toMatchObject({ status: "stopped", endReason: "manual", nextRunAt: null });
    expect((await data("contacts/c1")).activeEnrollmentId).toBeNull();
    const co = await data("companies/acme.com");
    expect(co.activeCadenceCount).toBe(0);
    expect(co.ownershipAnchorAt.toMillis()).toBe(NOW.getTime());
    await stopEnrollment(id, "resposta", "a@startrh.io", NOW);
    expect((await data(`enrollments/${id}`)).endReason).toBe("manual");
    expect((await data("companies/acme.com")).activeCadenceCount).toBe(0);
    const list = await interactions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "cadence_stopped", description: "Cadência Cad cad1 encerrada" });
  });

  it("concluida ends as completed", async () => {
    await stopEnrollment(id, "concluida", "sistema", NOW);
    expect((await data(`enrollments/${id}`)).status).toBe("completed");
  });

  it("callables: non-owner denied, master allowed", async () => {
    expect(await code(pauseEnrollmentImpl(other, { enrollmentId: id }, NOW))).toBe("permission-denied");
    expect(await code(stopEnrollmentImpl(other, { enrollmentId: id }, NOW))).toBe("permission-denied");
    await pauseEnrollmentImpl(master, { enrollmentId: id }, NOW);
    expect((await data(`enrollments/${id}`)).pauseReason).toBe("manual");
    await stopEnrollmentImpl(sdr, { enrollmentId: id }, NOW);
    expect((await data(`enrollments/${id}`)).status).toBe("stopped");
  });
});

describe("autoEnrollContact", () => {
  it("enrolls a new Apollo contact into the default cadence as sistema", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"], defaultCadenceId: "cad1" });
    await autoEnrollContact("c1", { source: "apollo_auto" }, NOW);
    const id = (await data("contacts/c1")).activeEnrollmentId;
    expect(id).toBeTruthy();
    expect((await data(`enrollments/${id}`)).enrolledBy).toBe("sistema");
  });

  it("skips hubspot contacts, missing default cadence, and does not throw on refusal", async () => {
    await autoEnrollContact("c1", { source: "apollo_auto" }, NOW); // no default cadence
    expect((await data("contacts/c1")).activeEnrollmentId).toBeNull();
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, defaultCadenceId: "cad1" });
    await autoEnrollContact("c1", { source: "hubspot" }, NOW);
    expect((await data("contacts/c1")).activeEnrollmentId).toBeNull();
    await contact("b", { cadenceBlocked: "exterior" });
    await expect(autoEnrollContact("b", { source: "apollo_auto" }, NOW)).resolves.toBeUndefined();
  });

  it("a transient error before the commit is rethrown; the trigger's retry enrolls once", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, defaultCadenceId: "cad1" });
    const spy = vi
      .spyOn(db, "runTransaction")
      .mockRejectedValueOnce(Object.assign(new Error("10 ABORTED: contention"), { code: 10 }));
    try {
      await expect(autoEnrollContact("c1", { source: "apollo_auto" }, NOW)).rejects.toThrow("ABORTED");
    } finally {
      spy.mockRestore();
    }
    expect((await data("contacts/c1")).activeEnrollmentId).toBeNull();
    await autoEnrollContact("c1", { source: "apollo_auto" }, NOW); // retry
    expect((await db.collection("enrollments").get()).size).toBe(1);
  });

  it("a failure after the commit is rethrown; the retry does not double-enroll", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, defaultCadenceId: "cad1" });
    enqueue.mockRejectedValueOnce(new Error("UNAVAILABLE"));
    await expect(autoEnrollContact("c1", { source: "apollo_auto" }, NOW)).rejects.toThrow("UNAVAILABLE");
    await autoEnrollContact("c1", { source: "apollo_auto" }, NOW); // retry: refused already_enrolled
    expect((await db.collection("enrollments").get()).size).toBe(1);
    // the step whose enqueue failed is recovered by the sweeper (active, nextRunAt set, no stepRun)
    const e = (await db.collection("enrollments").get()).docs[0].data();
    expect(e).toMatchObject({ status: "active", stepIndex: 0 });
    expect(e.nextRunAt).not.toBeNull();
  });

  it("does not throw when the default cadence is missing", async () => {
    await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, defaultCadenceId: "gone" });
    await expect(autoEnrollContact("c1", { source: "apollo_auto" }, NOW)).resolves.toBeUndefined();
    expect((await data("contacts/c1")).activeEnrollmentId).toBeNull();
    expect((await db.collection("enrollments").get()).size).toBe(0);
  });
});

describe("enqueueStep", () => {
  it("enqueues the payload and writes nextRunAt", async () => {
    await db.doc("enrollments/e9").set({ status: "active", stepIndex: 2, nextRunAt: null });
    const at = new Date("2026-12-11T14:00:00Z");
    const spy = vi.fn(async () => {});
    await enqueueStep("e9", 2, at, 1, { enqueue: spy });
    expect(spy).toHaveBeenCalledWith({ enrollmentId: "e9", stepIndex: 2, attempt: 1 }, { scheduleTime: at });
    expect((await data("enrollments/e9")).nextRunAt.toDate().getTime()).toBe(at.getTime());
  });

  it("does not write nextRunAt when the enrollment was paused or moved on meanwhile", async () => {
    await db.doc("enrollments/p1").set({ status: "paused", stepIndex: 2, nextRunAt: null });
    await db.doc("enrollments/p2").set({ status: "active", stepIndex: 3, nextRunAt: null });
    const spy = vi.fn(async () => {});
    const at = new Date("2026-12-11T14:00:00Z");
    await enqueueStep("p1", 2, at, 0, { enqueue: spy });
    await enqueueStep("p2", 2, at, 0, { enqueue: spy });
    expect((await data("enrollments/p1")).nextRunAt).toBeNull();
    expect((await data("enrollments/p2")).nextRunAt).toBeNull();
  });
});

describe("counter safety", () => {
  it("stop never takes activeCadenceCount below zero", async () => {
    await db.doc("companies/acme.com").delete();
    const r = (await enrollContact("c1", "cad1", "a@startrh.io", NOW)) as { enrollmentId: string };
    await db.doc("companies/acme.com").set({ domain: "acme.com", ownerEmail: "a@startrh.io", activeCadenceCount: 0 });
    await stopEnrollment(r.enrollmentId, "manual", "a@startrh.io", NOW);
    expect((await data("companies/acme.com")).activeCadenceCount).toBe(0);
  });
});
