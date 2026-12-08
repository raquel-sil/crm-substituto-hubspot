import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS, type Contact, type Enrollment, type ReplyAlert, type SdrTask } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  answerReplyAlertImpl,
  handleReplyByPhoneImpl,
  reclassifyReplyAlertImpl,
} from "../../src/services/replyAlerts";
import { engineTickImpl, escalateAlerts, notifyOverdueTasks, sweepLostSteps } from "../../src/jobs/engineSchedules";
import { executeStep } from "../../src/jobs/cadenceStep";
import { setStepEnqueue } from "../../src/jobs/stepQueue";
import { handleInbound } from "../../src/services/inbound";
import { addBusinessDays } from "../../src/domain/businessTime";
import type { UnipileClient } from "../../src/integrations/unipile";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z"); // Thursday 12:00 BRT
const hoursAgo = (h: number, from = NOW) => new Date(from.getTime() - h * 3_600_000);
const A = { email: "a@startrh.io", role: "sdr" as const };
const B = { email: "b@startrh.io", role: "sdr" as const };
const MASTER = { email: "master@startrh.io", role: "master" as const };

const enqueue = vi.fn(async (_p: unknown, _o: { scheduleTime: Date }) => {});

const contact = (over: Partial<Contact> = {}): Contact =>
  ({
    companyDomain: "exemplo.com.br",
    firstName: "Alice",
    lastName: "X",
    email: "alice@exemplo.com.br",
    linkedinSlug: "alice-x",
    ownerEmail: A.email,
    status: "novo",
    cadenceBlocked: null,
    activeEnrollmentId: null,
    ...over,
  }) as Contact;

const enrollment = (over: Partial<Enrollment> = {}): Enrollment =>
  ({
    contactId: "c1",
    companyDomain: "exemplo.com.br",
    ownerEmail: A.email,
    cadenceId: "cad1",
    cadenceName: "Varejo",
    version: 1,
    stepIndex: 1,
    status: "stopped",
    pauseReason: null,
    resumeAt: null,
    oooResumes: 0,
    nextRunAt: null,
    endReason: "resposta",
    enrolledBy: A.email,
    createdAt: Timestamp.fromDate(NOW),
    updatedAt: Timestamp.fromDate(NOW),
    ...over,
  }) as Enrollment;

const alert = (over: Partial<ReplyAlert> = {}): ReplyAlert =>
  ({
    ownerEmail: A.email,
    contactId: "c1",
    companyDomain: "exemplo.com.br",
    enrollmentId: "e1",
    channel: "email",
    accountId: "acc1",
    text: "Podemos conversar?",
    subject: "Oi",
    inboundId: "m1",
    chatId: null,
    category: "real",
    status: "pending",
    deadlineAt: Timestamp.fromDate(hoursAgo(-4)),
    escalatedAt: null,
    handledBy: null,
    handledAt: null,
    createdAt: Timestamp.fromDate(NOW),
    ...over,
  }) as ReplyAlert;

function fakeUnipile(over: Record<string, unknown> = {}) {
  return {
    sendEmail: vi.fn(async (_p: unknown) => ({ providerMessageId: "pm-1", trackingId: "tr-1" })),
    sendChatMessage: vi.fn(async (_c: string, _t: string) => ({ messageId: "msg-1" })),
    ...over,
  };
}
type Fake = ReturnType<typeof fakeUnipile>;
const deps = (f: Fake) => ({ unipile: f as unknown as UnipileClient });
const data = async (path: string) => (await db.doc(path).get()).data();
const col = async (name: string) => (await db.collection(name).get()).docs.map((d) => ({ id: d.id, ...d.data() }));

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  enqueue.mockClear();
  setStepEnqueue(enqueue);
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: [MASTER.email] });
  await db.doc("companies/exemplo.com.br").set({ activeCadenceCount: 0, allContactsDisqualified: false });
  await db.doc("contacts/c1").set(contact());
  await db.doc("enrollments/e1").set(enrollment());
  await db.doc("replyAlerts/a1").set(alert());
});

describe("answerReplyAlert", () => {
  it("answers an e-mail with replyTo and a Re: subject, records the SentMessage and marks answered", async () => {
    const f = fakeUnipile();
    await answerReplyAlertImpl(A, { alertId: "a1", text: "  Claro, amanhã?  " }, deps(f), NOW);
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
    expect(f.sendEmail.mock.calls[0][0]).toMatchObject({
      accountId: "acc1",
      replyTo: "m1",
      subject: "Re: Oi",
      to: { identifier: "alice@exemplo.com.br" },
    });
    const al = (await data("replyAlerts/a1"))!;
    expect(al).toMatchObject({ status: "answered", handledBy: A.email });
    expect(al.handledAt).toBeTruthy();
    const sent = await col("sentMessages");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: "email", accountId: "acc1", ownerEmail: A.email, providerMessageId: "pm-1" });
  });

  it("does not double the Re: prefix", async () => {
    await db.doc("replyAlerts/a1").update({ subject: "Re: Oi" });
    const f = fakeUnipile();
    await answerReplyAlertImpl(A, { alertId: "a1", text: "ok" }, deps(f), NOW);
    expect(f.sendEmail.mock.calls[0][0]).toMatchObject({ subject: "Re: Oi" });
  });

  it("answers LinkedIn through the chat, by the alert's account, also for the master", async () => {
    await db.doc("replyAlerts/a2").set(alert({ channel: "linkedin", chatId: "chat1", subject: null, inboundId: "m2" }));
    const f = fakeUnipile();
    await answerReplyAlertImpl(MASTER, { alertId: "a2", text: "Vamos sim" }, deps(f), NOW);
    expect(f.sendChatMessage).toHaveBeenCalledWith("chat1", "Vamos sim");
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect(await data("replyAlerts/a2")).toMatchObject({ status: "answered", handledBy: MASTER.email });
    expect((await data("sentMessages/reply_a2"))).toMatchObject({ channel: "linkedin_message", accountId: "acc1", chatId: "chat1" });
  });

  it("another SDR is denied and nothing is sent", async () => {
    const f = fakeUnipile();
    await expect(answerReplyAlertImpl(B, { alertId: "a1", text: "oi" }, deps(f), NOW)).rejects.toMatchObject({
      code: "permission-denied",
    });
    expect(f.sendEmail).not.toHaveBeenCalled();
    expect((await data("replyAlerts/a1"))?.status).toBe("pending");
  });

  it("empty text is invalid-argument", async () => {
    const f = fakeUnipile();
    await expect(answerReplyAlertImpl(A, { alertId: "a1", text: "   " }, deps(f), NOW)).rejects.toMatchObject({
      code: "invalid-argument",
    });
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("an alert already handled is failed-precondition", async () => {
    await db.doc("replyAlerts/a1").update({ status: "phone" });
    const f = fakeUnipile();
    await expect(answerReplyAlertImpl(A, { alertId: "a1", text: "oi" }, deps(f), NOW)).rejects.toMatchObject({
      code: "failed-precondition",
      message: "Este alerta já foi tratado",
    });
    expect(f.sendEmail).not.toHaveBeenCalled();
  });

  it("a disqualified, blocked or do-not-contact lead cannot be answered: nothing sent, alert stays pending", async () => {
    const cases: Array<[Partial<Contact>, boolean]> = [
      [{ status: "desqualificado" }, false],
      [{ cadenceBlocked: "nao_contatar" }, false],
      [{}, true],
    ];
    for (const [patch, dnc] of cases) {
      await db.doc("contacts/c1").set(contact(patch));
      await db.doc("doNotContact/email:alice@exemplo.com.br").delete();
      if (dnc) await db.doc("doNotContact/email:alice@exemplo.com.br").set({ key: "email:alice@exemplo.com.br", reason: "x" });
      const f = fakeUnipile();
      await expect(answerReplyAlertImpl(A, { alertId: "a1", text: "oi" }, deps(f), NOW)).rejects.toMatchObject({
        code: "failed-precondition",
        message: "Este contato não pode mais receber mensagens (desqualificado, bloqueado ou na lista de não contatar)",
      });
      expect(f.sendEmail).not.toHaveBeenCalled();
      expect((await data("replyAlerts/a1"))?.status).toBe("pending");
    }
  });

  it("two simultaneous answers send once", async () => {
    const f = fakeUnipile();
    const r = await Promise.allSettled([
      answerReplyAlertImpl(A, { alertId: "a1", text: "um" }, deps(f), NOW),
      answerReplyAlertImpl(MASTER, { alertId: "a1", text: "dois" }, deps(f), NOW),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
    expect((await data("replyAlerts/a1"))?.status).toBe("answered");
  });

  it("a failed send returns the alert to pending and surfaces the error", async () => {
    const f = fakeUnipile({ sendEmail: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(answerReplyAlertImpl(A, { alertId: "a1", text: "oi" }, deps(f), NOW)).rejects.toMatchObject({
      code: "internal",
      message: "Não foi possível enviar a resposta. Tente novamente.",
    });
    expect((await data("replyAlerts/a1"))?.status).toBe("pending");
    expect(await col("sentMessages")).toHaveLength(0);
    // and it can be answered again
    const g = fakeUnipile();
    await answerReplyAlertImpl(A, { alertId: "a1", text: "oi" }, deps(g), NOW);
    expect((await data("replyAlerts/a1"))?.status).toBe("answered");
  });
});

describe("reclassifyReplyAlert", () => {
  it("negativa disqualifies the contact, blocks it and records the correction", async () => {
    await reclassifyReplyAlertImpl(A, { alertId: "a1", category: "negativa" }, NOW);
    const c = (await data("contacts/c1"))!;
    expect(c).toMatchObject({ status: "desqualificado", cadenceBlocked: "nao_contatar" });
    expect((await data("doNotContact/email:alice@exemplo.com.br"))?.reason).toBe("negativa");
    expect(await data("replyAlerts/a1")).toMatchObject({ status: "reclassified", handledBy: A.email });
    const corr = await col("replyCorrections");
    expect(corr).toHaveLength(1);
    expect(corr[0]).toMatchObject({ text: "Podemos conversar?", from: "real", to: "negativa" });
  });

  it("ausencia reopens the stopped enrollment and pauses it with a return date", async () => {
    await reclassifyReplyAlertImpl(A, { alertId: "a1", category: "ausencia" }, NOW);
    const e = (await data("enrollments/e1"))!;
    expect(e).toMatchObject({ status: "paused", pauseReason: "ausencia", endReason: null, oooResumes: 1 });
    expect((e.resumeAt as Timestamp).toMillis()).toBeGreaterThan(NOW.getTime());
    expect((await data("contacts/c1"))?.activeEnrollmentId).toBe("e1");
    expect((await data("replyAlerts/a1"))?.status).toBe("reclassified");
  });

  it("automatica closes the alert and reopens the stopped cadence at its current step", async () => {
    await reclassifyReplyAlertImpl(A, { alertId: "a1", category: "automatica" }, NOW);
    expect((await data("replyAlerts/a1"))?.status).toBe("reclassified");
    expect((await data("contacts/c1"))).toMatchObject({ status: "novo", activeEnrollmentId: "e1" });
    const e = (await data("enrollments/e1"))!;
    expect(e).toMatchObject({ status: "active", endReason: null, stepIndex: 1 });
    expect((e.nextRunAt as Timestamp).toDate()).toEqual(NOW);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 1, attempt: 0 }, { scheduleTime: NOW });
    expect((await data("companies/exemplo.com.br"))?.activeCadenceCount).toBe(1);
    expect((await col("replyCorrections"))[0]).toMatchObject({ from: "real", to: "automatica" });
  });

  const realReplyThenAutomatica = async (scheduledAt: Date, reclassifyAt: Date) => {
    await db.doc("replyAlerts/a1").delete();
    await db.doc("enrollments/e1").set(enrollment({ status: "active", endReason: null, nextRunAt: Timestamp.fromDate(scheduledAt) }));
    await db.doc("contacts/c1").update({ activeEnrollmentId: "e1" });
    const inboundDeps = {
      classifier: { classify: vi.fn(async () => ({ category: "real" as const, returnDate: null })) },
      onQualifiedEngagement: vi.fn(async () => {}),
      phone: { apollo: { requestPhone: vi.fn() }, token: "t" },
    };
    await handleInbound(
      { channel: "email", accountId: "acc1", inboundId: "m9", fromIdentifier: "alice@exemplo.com.br", text: "Resposta automática", senderIsAccountOwner: false },
      inboundDeps,
      NOW,
    );
    expect((await data("enrollments/e1"))?.status).toBe("stopped");
    const [alertDoc] = (await db.collection("replyAlerts").get()).docs;
    enqueue.mockClear();
    await reclassifyReplyAlertImpl(A, { alertId: alertDoc.id, category: "automatica" }, reclassifyAt);
  };

  it("automatica keeps the pending step's delay: enqueued at step N's send time plus the delay, not now", async () => {
    // Step N went out 5 minutes before the auto-reply; step N+1 waits 2 business days after it.
    const stepNSentAt = new Date(NOW.getTime() - 5 * 60_000);
    const scheduled = addBusinessDays(stepNSentAt, 2, { ...DEFAULT_SETTINGS });
    await realReplyThenAutomatica(scheduled, new Date(NOW.getTime() + 10 * 60_000));
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 1, attempt: 0 }, { scheduleTime: scheduled });
    const e = (await data("enrollments/e1"))!;
    expect(e).toMatchObject({ status: "active", stepIndex: 1 });
    expect((e.nextRunAt as Timestamp).toDate()).toEqual(scheduled);
  });

  it("automatica after the step's scheduled time has passed: enqueued at the next business moment", async () => {
    const scheduled = hoursAgo(2, NOW);
    const later = new Date(NOW.getTime() + 30 * 60_000); // Thursday 12:30 BRT, inside the window
    await realReplyThenAutomatica(scheduled, later);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 1, attempt: 0 }, { scheduleTime: later });
  });

  it("reply -> real -> reclassified automatica: the cadence is active again and its step enqueued", async () => {
    await db.doc("replyAlerts/a1").delete();
    await db.doc("enrollments/e1").set(enrollment({ status: "active", endReason: null, nextRunAt: Timestamp.fromDate(NOW) }));
    await db.doc("contacts/c1").update({ activeEnrollmentId: "e1" });
    await db.doc("companies/exemplo.com.br").update({ activeCadenceCount: 1 });
    const inboundDeps = {
      classifier: { classify: vi.fn(async () => ({ category: "real" as const, returnDate: null })) },
      onQualifiedEngagement: vi.fn(async () => {}),
      phone: { apollo: { requestPhone: vi.fn() }, token: "t" },
    };
    await handleInbound(
      { channel: "email", accountId: "acc1", inboundId: "m9", fromIdentifier: "alice@exemplo.com.br", text: "Recebemos sua mensagem", senderIsAccountOwner: false },
      inboundDeps,
      NOW,
    );
    expect((await data("enrollments/e1"))?.status).toBe("stopped");
    const [alertDoc] = (await db.collection("replyAlerts").get()).docs;
    enqueue.mockClear();
    const later = new Date(NOW.getTime() + 30 * 60_000);
    await reclassifyReplyAlertImpl(A, { alertId: alertDoc.id, category: "automatica" }, later);
    expect(await data("enrollments/e1")).toMatchObject({ status: "active", endReason: null, stepIndex: 1 });
    expect((await data("contacts/c1"))?.activeEnrollmentId).toBe("e1");
    expect((await data("companies/exemplo.com.br"))?.activeCadenceCount).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 1, attempt: 0 }, { scheduleTime: later });
  });

  it("automatica on a manual step reopens its cancelled task, so the call is not skipped", async () => {
    await db.doc("sdrTasks/e1_1").set({
      ownerEmail: A.email, contactId: "c1", companyDomain: "exemplo.com.br", enrollmentId: "e1", stepIndex: 1,
      kind: "call", instructions: "Ligar", dueAt: Timestamp.fromDate(NOW), status: "cancelled", note: null,
      doneAt: Timestamp.fromDate(NOW),
    });
    await reclassifyReplyAlertImpl(A, { alertId: "a1", category: "automatica" }, NOW);
    expect(await data("sdrTasks/e1_1")).toMatchObject({ status: "open", doneAt: null });
    expect((await data("enrollments/e1"))?.status).toBe("active");
  });

  it("automatica does not reopen the cadence of a blocked, disqualified or do-not-contact lead", async () => {
    for (const setup of [
      () => db.doc("contacts/c1").update({ cadenceBlocked: "nao_contatar" }),
      () => db.doc("contacts/c1").update({ status: "desqualificado" }),
      () => db.doc("doNotContact/email:alice@exemplo.com.br").set({ key: "email:alice@exemplo.com.br" }),
    ]) {
      await db.doc("contacts/c1").set(contact());
      await db.doc("doNotContact/email:alice@exemplo.com.br").delete();
      await db.doc("replyAlerts/a1").set(alert());
      await setup();
      await reclassifyReplyAlertImpl(A, { alertId: "a1", category: "automatica" }, NOW);
      expect((await data("replyAlerts/a1"))?.status).toBe("reclassified");
      expect((await data("enrollments/e1"))?.status).toBe("stopped");
      expect((await data("contacts/c1"))?.activeEnrollmentId).toBeNull();
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("two simultaneous reclassifications: exactly one is applied", async () => {
    const r = await Promise.allSettled([
      reclassifyReplyAlertImpl(A, { alertId: "a1", category: "negativa" }, NOW),
      reclassifyReplyAlertImpl(MASTER, { alertId: "a1", category: "ausencia" }, NOW),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const corr = await col("replyCorrections");
    expect(corr).toHaveLength(1);
    const c = (await data("contacts/c1"))!;
    const e = (await data("enrollments/e1"))!;
    if ((corr[0] as unknown as { to: string }).to === "negativa") {
      expect(c.status).toBe("desqualificado");
      expect(e.status).toBe("stopped");
    } else {
      expect(c.status).toBe("novo");
      expect(e.status).toBe("paused");
    }
  });

  it("rejects an unknown category, other SDRs and handled alerts", async () => {
    await expect(reclassifyReplyAlertImpl(A, { alertId: "a1", category: "real" }, NOW)).rejects.toMatchObject({ code: "invalid-argument" });
    await expect(reclassifyReplyAlertImpl(B, { alertId: "a1", category: "negativa" }, NOW)).rejects.toMatchObject({ code: "permission-denied" });
    await db.doc("replyAlerts/a1").update({ status: "answered" });
    await expect(reclassifyReplyAlertImpl(A, { alertId: "a1", category: "negativa" }, NOW)).rejects.toMatchObject({ code: "failed-precondition" });
  });
});

describe("handleReplyByPhone", () => {
  it("without a note is invalid-argument", async () => {
    await expect(handleReplyByPhoneImpl(A, { alertId: "a1", note: " " }, NOW)).rejects.toMatchObject({ code: "invalid-argument" });
    expect((await data("replyAlerts/a1"))?.status).toBe("pending");
  });

  it("with a note writes the call to the contact history and marks phone", async () => {
    await handleReplyByPhoneImpl(A, { alertId: "a1", note: "Liguei, agendamos terça" }, NOW);
    const h = await db.collection("contacts/c1/history").get();
    expect(h.size).toBe(1);
    expect(h.docs[0].data()).toMatchObject({ type: "call", body: "Liguei, agendamos terça" });
    expect(await data("replyAlerts/a1")).toMatchObject({ status: "phone", handledBy: A.email });
    await expect(handleReplyByPhoneImpl(A, { alertId: "a1", note: "de novo" }, NOW)).rejects.toMatchObject({ code: "failed-precondition" });
    expect((await db.collection("contacts/c1/history").get()).size).toBe(1);
  });
});

describe("engineTick", () => {
  it("escalates an overdue alert once, even with two ticks, notifying the masters", async () => {
    await db.doc("replyAlerts/a1").update({ deadlineAt: Timestamp.fromDate(hoursAgo(1)) });
    await db.doc("replyAlerts/late-other").set(alert({ deadlineAt: Timestamp.fromDate(hoursAgo(-2)), inboundId: "m9" }));
    await db.doc("replyAlerts/handled").set(alert({ status: "answered", deadlineAt: Timestamp.fromDate(hoursAgo(3)) }));
    const [t1, t2] = await Promise.all([engineTickImpl(NOW), engineTickImpl(NOW)]);
    await engineTickImpl(NOW);
    expect(t1.escalated + t2.escalated).toBe(1);
    expect((await data("replyAlerts/a1"))?.escalatedAt).toBeTruthy();
    expect((await data("replyAlerts/late-other"))?.escalatedAt).toBeNull();
    expect((await data("replyAlerts/handled"))?.escalatedAt).toBeNull();
    const notes = (await col("notifications")).filter((n) => (n as { kind: string }).kind === "reply_escalated");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ to: MASTER.email, read: false, message: "Resposta de Alice X sem retorno há 4 horas úteis" });
  });

  it("already escalated alerts do not starve a new overdue one", async () => {
    for (let i = 0; i < 3; i++) {
      await db.doc(`replyAlerts/old${i}`).set(alert({
        deadlineAt: Timestamp.fromDate(hoursAgo(10 + i)), escalatedAt: Timestamp.fromDate(hoursAgo(5)), inboundId: `o${i}`,
      }));
    }
    await db.doc("replyAlerts/fresh").set(alert({ deadlineAt: Timestamp.fromDate(hoursAgo(1)), inboundId: "n1" }));
    expect(await escalateAlerts(NOW, 2)).toBe(1);
    expect((await data("replyAlerts/fresh"))?.escalatedAt).toBeTruthy();
  });

  it("one failing alert does not abort the escalation pass", async () => {
    await db.doc("replyAlerts/a1").update({ deadlineAt: Timestamp.fromDate(hoursAgo(2)) });
    // a notification doc already in the way makes tx.create fail for a1 only
    await db.doc(`notifications/reply_escalated_a1_${MASTER.email}`).set({ kind: "x" });
    await db.doc("replyAlerts/a2").set(alert({ deadlineAt: Timestamp.fromDate(hoursAgo(1)), inboundId: "m2" }));
    expect(await escalateAlerts(NOW)).toBe(1);
    expect((await data("replyAlerts/a2"))?.escalatedAt).toBeTruthy();
  });

  it("alerts stuck in answering or reclassifying for over 15 minutes go back to pending", async () => {
    const old = Timestamp.fromDate(new Date(NOW.getTime() - 20 * 60_000));
    const recent = Timestamp.fromDate(new Date(NOW.getTime() - 5 * 60_000));
    await db.doc("replyAlerts/a1").update({ status: "answering", claimedAt: old });
    await db.doc("replyAlerts/s2").set({ ...alert({ inboundId: "m2" }), status: "reclassifying", claimedAt: old });
    await db.doc("replyAlerts/s3").set({ ...alert({ inboundId: "m3" }), status: "answering", claimedAt: recent });
    const t = await engineTickImpl(NOW);
    expect(t.unstuck).toBe(2);
    expect((await data("replyAlerts/a1"))?.status).toBe("pending");
    expect((await data("replyAlerts/s2"))?.status).toBe("pending");
    expect((await data("replyAlerts/s3"))?.status).toBe("answering");
  });

  it("resumes a due absence: back to active and the step enqueued", async () => {
    await db.doc("enrollments/e1").update({
      status: "paused", pauseReason: "ausencia", endReason: null, resumeAt: Timestamp.fromDate(hoursAgo(1)), nextRunAt: null,
    });
    await db.doc("enrollments/e2").set(enrollment({
      status: "paused", pauseReason: "ausencia", endReason: null, resumeAt: Timestamp.fromDate(hoursAgo(-48)),
    }));
    await db.doc("enrollments/e3").set(enrollment({
      status: "paused", pauseReason: "manual", endReason: null, resumeAt: Timestamp.fromDate(hoursAgo(1)),
    }));
    const t = await engineTickImpl(NOW);
    expect(t.resumed).toBe(1);
    const e = (await data("enrollments/e1"))!;
    expect(e).toMatchObject({ status: "active", pauseReason: null, resumeAt: null });
    expect((e.nextRunAt as Timestamp).toDate()).toEqual(NOW); // inside the window: now
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: "e1", stepIndex: 1, attempt: 0 }, { scheduleTime: NOW });
    expect((await data("enrollments/e2"))?.status).toBe("paused");
    expect((await data("enrollments/e3"))?.status).toBe("paused");
    await engineTickImpl(NOW);
    expect(enqueue.mock.calls.filter(([p]) => (p as { enrollmentId: string }).enrollmentId === "e1")).toHaveLength(1);
  });

  const task = (over: Partial<SdrTask> = {}): SdrTask =>
    ({
      ownerEmail: A.email, contactId: "c1", companyDomain: "exemplo.com.br", enrollmentId: "e1", stepIndex: 2,
      kind: "call", instructions: "Ligar", dueAt: Timestamp.fromDate(hoursAgo(30)), status: "open", note: null, doneAt: null,
      ...over,
    }) as SdrTask;

  it("notifies the owner of overdue manual tasks once per day", async () => {
    await db.doc("sdrTasks/t1").set(task());
    await db.doc("sdrTasks/t2").set(task({ stepIndex: 3, dueAt: Timestamp.fromDate(hoursAgo(50)) }));
    await db.doc("sdrTasks/fresh").set(task({ dueAt: Timestamp.fromDate(hoursAgo(2)) }));
    await db.doc("sdrTasks/done").set(task({ status: "done" }));
    await db.doc("sdrTasks/cancelled").set(task({ stepIndex: 4, status: "cancelled" as SdrTask["status"] }));
    await db.doc("sdrTasks/b1").set(task({ ownerEmail: B.email }));
    await engineTickImpl(NOW);
    await engineTickImpl(new Date(NOW.getTime() + 15 * 60_000));
    const notes = (await col("notifications")).filter((n) => (n as { kind: string }).kind === "tasks_overdue");
    expect(notes).toHaveLength(2);
    expect(notes.find((n) => (n as { to: string }).to === A.email)).toMatchObject({ message: "Você tem 2 tarefas manuais atrasadas" });
    // next day: a new notification
    await engineTickImpl(new Date(NOW.getTime() + 24 * 3_600_000));
    expect((await col("notifications")).filter((n) => (n as { kind: string }).kind === "tasks_overdue")).toHaveLength(4);
  });

  it("overdue tasks are counted across pages", async () => {
    for (let i = 0; i < 5; i++) await db.doc(`sdrTasks/p${i}`).set(task({ stepIndex: i, dueAt: Timestamp.fromDate(hoursAgo(30 + i)) }));
    expect(await notifyOverdueTasks(NOW, 2)).toBe(1);
    const n = (await col("notifications")).filter((x) => (x as unknown as { kind: string }).kind === "tasks_overdue");
    expect(n[0]).toMatchObject({ message: "Você tem 5 tarefas manuais atrasadas" });
  });

  it("a task due only hours ago, or yesterday over a weekend gap, is not yet overdue", async () => {
    // Monday 2026-12-14 10:00 BRT: a task due Friday 17:00 BRT has not been open a full business day
    const monday = new Date("2026-12-14T13:00:00Z");
    await db.doc("sdrTasks/t1").set(task({ dueAt: Timestamp.fromDate(new Date("2026-12-11T20:00:00Z")) }));
    await engineTickImpl(monday);
    expect((await col("notifications")).filter((n) => (n as { kind: string }).kind === "tasks_overdue")).toHaveLength(0);
  });

  describe("sweeper", () => {
    const active = (over: Partial<Enrollment> = {}) =>
      enrollment({ status: "active", endReason: null, nextRunAt: Timestamp.fromDate(hoursAgo(2)), ...over });
    const sweeps = () => enqueue.mock.calls.filter(([p]) => (p as { enrollmentId: string }).enrollmentId === "s1");

    it("re-enqueues an overdue active enrollment with no stepRun once, even across two ticks", async () => {
      await db.doc("enrollments/s1").set(active());
      const t1 = await engineTickImpl(NOW);
      const t2 = await engineTickImpl(NOW);
      expect(t1.requeued).toBe(1);
      expect(t2.requeued).toBe(0);
      expect(sweeps()).toHaveLength(1);
      expect(sweeps()[0]).toEqual([{ enrollmentId: "s1", stepIndex: 1, attempt: 0 }, { scheduleTime: NOW }]);
    });

    it("re-enqueues at the next business moment when the tick runs outside the window", async () => {
      await db.doc("enrollments/s1").set(active());
      const night = new Date("2026-12-10T23:00:00Z"); // Thu 20:00 BRT
      await engineTickImpl(night);
      expect(sweeps()[0][1].scheduleTime).toEqual(new Date("2026-12-11T12:00:00Z")); // Fri 09:00 BRT
    });

    it("leaves alone: recent nextRunAt, live running claim, manual done step, paused enrollments", async () => {
      await db.doc("enrollments/s1").set(active({ nextRunAt: Timestamp.fromDate(hoursAgo(0.2)) }));
      await db.doc("enrollments/s2").set(active());
      await db.doc("stepRuns/s2_1").set({ state: "running", startedAt: Timestamp.fromDate(new Date(NOW.getTime() - 2 * 60_000)), failures: 0 });
      await db.doc("enrollments/s3").set(active());
      await db.doc("stepRuns/s3_1").set({ state: "done", outcome: "manual", startedAt: Timestamp.fromDate(hoursAgo(1)) });
      await db.doc("enrollments/s4").set(active({ status: "paused", pauseReason: "manual" }));
      const t = await engineTickImpl(NOW);
      expect(t.requeued).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("re-enqueues a running claim older than 10 minutes", async () => {
      await db.doc("enrollments/s1").set(active());
      await db.doc("stepRuns/s1_1").set({ state: "running", startedAt: Timestamp.fromDate(new Date(NOW.getTime() - 11 * 60_000)), failures: 0 });
      expect((await engineTickImpl(NOW)).requeued).toBe(1);
      expect(sweeps()).toHaveLength(1);
    });

    it("skipped enrollments never fill the pages: a lost step behind them is still swept", async () => {
      for (const n of ["m1", "m2", "m3"]) {
        await db.doc(`enrollments/${n}`).set(active({ nextRunAt: Timestamp.fromDate(hoursAgo(10)) }));
        await db.doc(`stepRuns/${n}_1`).set({ state: "done", outcome: "manual", startedAt: Timestamp.fromDate(hoursAgo(10)) });
      }
      await db.doc("enrollments/s1").set(active());
      expect(await sweepLostSteps(NOW, { page: 2, max: 1000 })).toBe(1);
      expect(sweeps()).toHaveLength(1);
    });

    it("a swept done-but-not-advanced enrollment: the runner sends nothing and advances once", async () => {
      await db.doc("cadences/cad1").set({ name: "Varejo", createdBy: A.email, status: "active", currentVersion: 1 });
      const st = { channel: "email", delayBusinessDays: 0, subject: "Oi", body: "Corpo" };
      await db.doc("cadences/cad1/versions/1").set({ version: 1, steps: [st, st] });
      await db.doc("unipileAccounts/acc-mail").set({
        accountId: "acc-mail", ownerEmail: A.email, provider: "GOOGLE", status: "ok", providerUserId: null,
        displayName: "x", nextActionAt: null, updatedAt: Timestamp.fromDate(NOW),
      });
      await db.doc("enrollments/s1").set(active({ stepIndex: 0 }));
      await db.doc("stepRuns/s1_0").set({ state: "done", outcome: "sent", startedAt: Timestamp.fromDate(hoursAgo(1)) });
      expect((await engineTickImpl(NOW)).requeued).toBe(1);
      const f = fakeUnipile();
      const payload = { enrollmentId: "s1", stepIndex: 0, attempt: 0 };
      const client = f as unknown as UnipileClient;
      expect(await executeStep(payload, client, NOW)).toBe("noop");
      expect(await executeStep(payload, client, NOW)).toBe("noop");
      expect(f.sendEmail).not.toHaveBeenCalled();
      expect((await data("enrollments/s1"))?.stepIndex).toBe(1);
      expect(enqueue.mock.calls.filter(([p]) => (p as { stepIndex: number }).stepIndex === 1)).toHaveLength(1);
    });

    it("re-enqueues a stale released claim and a done send whose advance was lost", async () => {
      await db.doc("enrollments/s1").set(active());
      await db.doc("stepRuns/s1_1").set({ state: "released", startedAt: Timestamp.fromDate(hoursAgo(1)), failures: 1 });
      await db.doc("enrollments/s2").set(active());
      await db.doc("stepRuns/s2_1").set({ state: "done", outcome: "sent", startedAt: Timestamp.fromDate(hoursAgo(1)) });
      await db.doc("enrollments/s3").set(active());
      await db.doc("stepRuns/s3_1").set({ state: "released", startedAt: Timestamp.fromDate(hoursAgo(0.1)), failures: 1 });
      const t = await engineTickImpl(NOW);
      expect(t.requeued).toBe(2);
      const ids = enqueue.mock.calls.map(([p]) => (p as { enrollmentId: string }).enrollmentId).sort();
      expect(ids).toEqual(["s1", "s2"]);
    });
  });
});
