import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS, type Contact, type Enrollment, type SdrTask } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { completeSdrTaskImpl } from "../../src/services/sdrTaskCallables";
import { stopEnrollment } from "../../src/services/enrollment";
import { executeStep } from "../../src/jobs/cadenceStep";
import { sweepLostSteps } from "../../src/jobs/engineSchedules";
import { setStepEnqueue } from "../../src/jobs/stepQueue";
import type { UnipileClient } from "../../src/integrations/unipile";

const CLEAR_URL = "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z"); // Thursday 12:00 BRT
const A = { email: "a@startrh.io", role: "sdr" as const };
const B = { email: "b@startrh.io", role: "sdr" as const };
const MASTER = { email: "master@startrh.io", role: "master" as const };

const enqueue = vi.fn(async (_p: unknown, _o: { scheduleTime: Date }) => {});
const data = async (path: string) => (await db.doc(path).get()).data();

const task = (over: Partial<SdrTask> = {}): SdrTask => ({
  ownerEmail: A.email,
  contactId: "c1",
  companyDomain: "exemplo.com.br",
  enrollmentId: "e1",
  stepIndex: 0,
  kind: "call",
  instructions: "Ligar",
  dueAt: Timestamp.fromDate(NOW),
  status: "open",
  note: null,
  doneAt: null,
  ...over,
});

const enrollment = (over: Partial<Enrollment> = {}): Enrollment =>
  ({
    contactId: "c1",
    companyDomain: "exemplo.com.br",
    ownerEmail: A.email,
    cadenceId: "cad1",
    cadenceName: "Varejo",
    version: 1,
    stepIndex: 0,
    status: "active",
    pauseReason: null,
    resumeAt: null,
    oooResumes: 0,
    nextRunAt: null,
    endReason: null,
    enrolledBy: A.email,
    createdAt: Timestamp.fromDate(NOW),
    updatedAt: Timestamp.fromDate(NOW),
    ...over,
  }) as Enrollment;

const steps = [
  { channel: "call", delayBusinessDays: 0, body: "Ligar" },
  { channel: "email", delayBusinessDays: 2, subject: "Oi", body: "Olá" },
];

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  enqueue.mockClear();
  setStepEnqueue(enqueue);
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: [MASTER.email] });
  await db.doc("cadences/cad1").set({ name: "Varejo", status: "active", currentVersion: 1 });
  await db.doc("cadences/cad1/versions/1").set({ version: 1, steps });
  await db.doc("contacts/c1").set({
    companyDomain: "exemplo.com.br",
    firstName: "Alice",
    email: "alice@exemplo.com.br",
    ownerEmail: A.email,
    status: "novo",
    cadenceBlocked: null,
  } as Partial<Contact>);
  await db.doc("enrollments/e1").set(enrollment({ nextRunAt: Timestamp.fromDate(NOW) }));
  await db.doc("sdrTasks/e1_0").set(task());
  await db.doc("stepRuns/e1_0").set({ enrollmentId: "e1", stepIndex: 0, channel: "call", state: "done", outcome: "manual" });
});

describe("completeSdrTask", () => {
  it("done: records status, note and doneAt, writes the call to the contact history and schedules the next step", async () => {
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "  Falei com ela  " }, NOW);
    expect(await data("sdrTasks/e1_0")).toMatchObject({ status: "done", note: "Falei com ela" });
    expect((await data("sdrTasks/e1_0"))?.doneAt).toBeTruthy();
    const hist = (await db.collection("contacts/c1/history").get()).docs.map((d) => d.data());
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ type: "call", body: "Falei com ela", hubspotId: "", createdBy: A.email });
    expect(await data("enrollments/e1")).toMatchObject({ stepIndex: 1, status: "active" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ enrollmentId: "e1", stepIndex: 1 });
    // 2 business days after Thursday noon: Monday 14/12
    expect(enqueue.mock.calls[0][1].scheduleTime.toISOString().slice(0, 10)).toBe("2026-12-14");
  });

  it("skipped schedules the next step too, without history", async () => {
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "skipped" }, NOW);
    expect(await data("sdrTasks/e1_0")).toMatchObject({ status: "skipped", note: null });
    expect((await db.collection("contacts/c1/history").get()).size).toBe(0);
    expect(await data("enrollments/e1")).toMatchObject({ stepIndex: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("the last step completes the cadence", async () => {
    await db.doc("enrollments/e1").update({ stepIndex: 1 });
    await db.doc("sdrTasks/e1_0").delete();
    await db.doc("sdrTasks/e1_1").set(task({ stepIndex: 1, kind: "task" }));
    await completeSdrTaskImpl(A, { taskId: "e1_1", outcome: "done" }, NOW);
    expect(await data("enrollments/e1")).toMatchObject({ status: "completed", endReason: "concluida" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a call without a note is invalid-argument and stays open", async () => {
    for (const note of [undefined, "   "]) {
      await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note }, NOW)).rejects.toMatchObject({
        code: "invalid-argument",
      });
    }
    expect((await data("sdrTasks/e1_0"))?.status).toBe("open");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a non-call task completes without a note", async () => {
    await db.doc("sdrTasks/e1_0").update({ kind: "task" });
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done" }, NOW);
    expect((await data("sdrTasks/e1_0"))?.status).toBe("done");
    expect((await db.collection("contacts/c1/history").get()).size).toBe(0);
  });

  it("invalid outcome or missing taskId is invalid-argument; unknown task is not-found", async () => {
    await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "x" }, NOW)).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(completeSdrTaskImpl(A, { outcome: "done" }, NOW)).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(completeSdrTaskImpl(A, { taskId: "nope", outcome: "done", note: "x" }, NOW)).rejects.toMatchObject({
      code: "not-found",
    });
  });

  it("another SDR is denied; the master may complete it", async () => {
    await expect(completeSdrTaskImpl(B, { taskId: "e1_0", outcome: "done", note: "x" }, NOW)).rejects.toMatchObject({
      code: "permission-denied",
    });
    expect((await data("sdrTasks/e1_0"))?.status).toBe("open");
    await completeSdrTaskImpl(MASTER, { taskId: "e1_0", outcome: "done", note: "x" }, NOW);
    expect((await data("sdrTasks/e1_0"))?.status).toBe("done");
    expect((await db.collection("contacts/c1/history").get()).docs[0].data().createdBy).toBe(MASTER.email);
  });

  it("completing twice is failed-precondition and advances once; concurrent calls have one winner", async () => {
    const r = await Promise.allSettled([
      completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "um" }, NOW),
      completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "skipped" }, NOW),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const lost = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "failed-precondition", message: "Esta tarefa já foi concluída" });
    await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW)).rejects.toMatchObject({
      code: "failed-precondition",
      message: "Esta tarefa já foi concluída",
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await data("enrollments/e1"))?.stepIndex).toBe(1);
  });

  it("a stopped enrollment is left alone", async () => {
    await db.doc("enrollments/e1").update({ status: "stopped", endReason: "resposta" });
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW);
    expect(await data("enrollments/e1")).toMatchObject({ stepIndex: 0, status: "stopped" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("if scheduling fails the task is reopened so the SDR can retry", async () => {
    enqueue.mockRejectedValueOnce(new Error("queue down"));
    await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW)).rejects.toThrow();
    expect(await data("sdrTasks/e1_0")).toMatchObject({ status: "open", note: null, doneAt: null });
    expect((await db.collection("contacts/c1/history").get()).size).toBe(0);
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW);
    expect((await data("enrollments/e1"))?.stepIndex).toBe(1);
  });

  it("neither the executor nor the sweeper acts twice on the completed manual step", async () => {
    await completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW);
    expect(await data("stepRuns/e1_0")).toMatchObject({ state: "done", outcome: "manual" });
    enqueue.mockClear();
    // late redelivery of the old step: the enrollment is already on step 1
    const unipile = {} as UnipileClient;
    expect(await executeStep({ enrollmentId: "e1", stepIndex: 0, attempt: 0 }, unipile, NOW)).toBe("noop");
    // sweeper: nextRunAt is the new future time, and step 0's run is not looked at
    expect(await sweepLostSteps(new Date(NOW.getTime() + 60 * 60_000))).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a crash after the task was closed: the sweeper re-enqueues the step and the executor advances it once", async () => {
    // simulates the commit of the task without the advance
    await db.doc("sdrTasks/e1_0").update({ status: "done", note: "x", doneAt: Timestamp.fromDate(NOW) });
    const later = new Date(NOW.getTime() + 60 * 60_000); // 13:00 BRT, past the 30 min grace
    expect(await sweepLostSteps(later)).toBe(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({ enrollmentId: "e1", stepIndex: 0 });
    enqueue.mockClear();
    const unipile = {} as UnipileClient;
    expect(await executeStep({ enrollmentId: "e1", stepIndex: 0, attempt: 0 }, unipile, later)).toBe("noop");
    expect(await data("enrollments/e1")).toMatchObject({ stepIndex: 1, status: "active" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    // a redelivery does not advance again
    expect(await executeStep({ enrollmentId: "e1", stepIndex: 0, attempt: 0 }, unipile, later)).toBe("noop");
    expect((await data("enrollments/e1"))?.stepIndex).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("a manual step whose task is still open is left alone by the sweeper and the executor", async () => {
    const later = new Date(NOW.getTime() + 60 * 60_000);
    expect(await sweepLostSteps(later)).toBe(0);
    expect(await executeStep({ enrollmentId: "e1", stepIndex: 0, attempt: 0 }, {} as UnipileClient, later)).toBe("noop");
    expect((await data("enrollments/e1"))?.stepIndex).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("if reopening also fails, the original error is rethrown", async () => {
    enqueue.mockRejectedValueOnce(new Error("queue down"));
    const orig = db.runTransaction.bind(db) as (fn: unknown, o?: unknown) => Promise<unknown>;
    let n = 0;
    const spy = vi
      .spyOn(db, "runTransaction")
      .mockImplementation(((fn: unknown, o?: unknown) =>
        ++n === 2 ? Promise.reject(new Error("reopen boom")) : orig(fn, o)) as never);
    try {
      await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW)).rejects.toThrow(
        "queue down",
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe("ending an enrollment cancels its open task", () => {
  it("stop (any reason) cancels the open task of the current step, without history; completing it is failed-precondition", async () => {
    await stopEnrollment("e1", "resposta", "system", NOW);
    expect(await data("sdrTasks/e1_0")).toMatchObject({ status: "cancelled", note: null });
    expect((await db.collection("contacts/c1/history").get()).size).toBe(0);
    await expect(completeSdrTaskImpl(A, { taskId: "e1_0", outcome: "done", note: "x" }, NOW)).rejects.toMatchObject({
      code: "failed-precondition",
      message: "Esta tarefa foi cancelada porque a cadência foi encerrada",
    });
    expect((await db.collection("contacts/c1/history").get()).size).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a manual stop also cancels; a task already done is left as is", async () => {
    await db.doc("sdrTasks/e1_0").update({ status: "done", note: "ok" });
    await stopEnrollment("e1", "manual", A.email, NOW);
    expect(await data("sdrTasks/e1_0")).toMatchObject({ status: "done", note: "ok" });
    await db.doc("enrollments/e2").set(enrollment({ contactId: "c1" }));
    await db.doc("sdrTasks/e2_0").set(task({ enrollmentId: "e2" }));
    await stopEnrollment("e2", "manual", A.email, NOW);
    expect((await data("sdrTasks/e2_0"))?.status).toBe("cancelled");
  });
});
