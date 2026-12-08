import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { enrollContact, stopEnrollment } from "../../src/services/enrollment";
import { setCompanyOwner } from "../../src/services/companyOwner";
import { setStepEnqueue } from "../../src/jobs/stepQueue";
import { advanceEnrollment, executeStep } from "../../src/jobs/cadenceStep";
import { UnipileError, type UnipileClient } from "../../src/integrations/unipile";
import { addBusinessDays } from "../../src/domain/businessTime";
import { textToHtml } from "../../src/services/stepActions";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
// Tuesday 2026-12-08 10:00 in Sao Paulo
const NOW = new Date("2026-12-08T13:00:00Z");
const S = DEFAULT_SETTINGS;
const A = "a@startrh.io";
const B = "b@startrh.io";
const enqueue = vi.fn(async (_p: unknown, _o: { scheduleTime: Date }) => {});

const email = (o: object = {}) => ({
  channel: "email", delayBusinessDays: 0, subject: "Olá {{primeiro_nome}}",
  body: "Oi {{primeiro_nome}}, aqui é {{sdr_nome}} sobre a {{empresa}}.\nVeja https://startrh.io/case", ...o,
});
const invite = (o: object = {}) => ({ channel: "linkedin_invite", delayBusinessDays: 0, body: "", ...o });
const message = (o: object = {}) => ({ channel: "linkedin_message", delayBusinessDays: 0, body: "Oi {{primeiro_nome}}", ...o });
const comment = (o: object = {}) => ({ channel: "linkedin_comment", delayBusinessDays: 0, body: "Ótimo post!", ...o });

function fakeUnipile(o: Record<string, unknown> = {}) {
  const f = {
    sendEmail: vi.fn(async (_p: unknown) => ({ providerMessageId: "pm-1", trackingId: "tr-1" })),
    getUserProfile: vi.fn(async (_a: string, _i: string) => ({
      providerId: "prov-1", publicIdentifier: "ana", isRelationship: false,
    })),
    sendInvitation: vi.fn(async (_a: string, _p: string) => ({ invitationId: "inv-1" })),
    startChat: vi.fn(async (_a: string, _p: string, _t: string) => ({ chatId: "chat-1" })),
    sendChatMessage: vi.fn(async () => ({ messageId: "m-1" })),
    listUserPosts: vi.fn(async (_a: string, _p: string, _l: number) => [] as Array<{ socialId: string; date: string }>),
    commentPost: vi.fn(async (_a: string, _s: string, _t: string) => {}),
    ...o,
  };
  return f;
}
type Fake = ReturnType<typeof fakeUnipile>;
const client = (f: Fake) => f as unknown as UnipileClient;
const sends = (f: Fake) =>
  f.sendEmail.mock.calls.length + f.sendInvitation.mock.calls.length + f.startChat.mock.calls.length +
  f.commentPost.mock.calls.length;
const anyCall = (f: Fake) =>
  Object.values(f).reduce((n, fn) => n + (fn as { mock: { calls: unknown[] } }).mock.calls.length, 0);

async function cadence(steps: object[], name = "Varejo") {
  await db.doc("cadences/cad1").set({ name, createdBy: A, status: "active", currentVersion: 1 });
  await db.doc("cadences/cad1/versions/1").set({ version: 1, steps });
}
const data = async (path: string) => (await db.doc(path).get()).data();
const interactions = async () =>
  (await db.collection("interactions").get()).docs.map((d) => d.data()).filter((i) => !i.kind.startsWith("cadence_"));

async function enroll(steps: object[], contact: Record<string, unknown> = {}): Promise<string> {
  await cadence(steps);
  await db.doc("contacts/c1").set({
    companyDomain: "acme.com", ownerEmail: A, status: "novo", cadenceBlocked: null, source: "apollo_auto",
    firstName: "Ana", lastName: "Souza", title: "Gerente de RH", email: "ana@acme.com",
    linkedinSlug: "ana-souza", linkedinProviderId: null, activeEnrollmentId: null, ...contact,
  });
  const r = await enrollContact("c1", "cad1", A, NOW);
  enqueue.mockClear();
  return (r as { enrollmentId: string }).enrollmentId;
}
const account = (id: string, owner: string, provider: string, status = "ok") =>
  db.doc(`unipileAccounts/${id}`).set({
    accountId: id, ownerEmail: owner, provider, status, providerUserId: null, displayName: id,
    nextActionAt: null, updatedAt: Timestamp.fromDate(NOW),
  });
const run = (id: string, stepIndex: number, f: Fake, now = NOW, final = false) =>
  executeStep({ enrollmentId: id, stepIndex, attempt: 0 }, client(f), now, { finalAttempt: final, rnd: () => 0 });

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  enqueue.mockClear();
  setStepEnqueue(enqueue);
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await db.doc(`users/${A}`).set({ email: A, name: "Raquel", activeLeadCount: 1 });
  await db.doc(`users/${B}`).set({ email: B, name: "Bruno", activeLeadCount: 0 });
  await db.doc("companies/acme.com").set({
    domain: "acme.com", name: "Acme", ownerEmail: A, activeCadenceCount: 0,
    ownershipAnchorAt: Timestamp.fromDate(new Date("2026-12-01T00:00:00Z")),
  });
  await account("a-mail", A, "GOOGLE");
  await account("a-li", A, "LINKEDIN");
  await account("b-mail", B, "GOOGLE");
  await account("b-li", B, "LINKEDIN");
});

describe("executeStep: email", () => {
  it("sends with trackingLabel, records SentMessage and interaction, schedules the next step", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 2 })]);
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("sent");
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
    expect(f.sendEmail.mock.calls[0][0]).toEqual({
      accountId: "a-mail",
      to: { identifier: "ana@acme.com", displayName: "Ana Souza" },
      subject: "Olá Ana",
      bodyHtml:
        'Oi Ana, aqui é Raquel sobre a Acme.<br>Veja <a href="https://startrh.io/case">https://startrh.io/case</a>',
      trackingLabel: `${id}:0`,
      idempotencyKey: `${id}:0`,
    });
    expect(await data(`sentMessages/${id}_0`)).toMatchObject({
      channel: "email", accountId: "a-mail", ownerEmail: A, contactId: "c1", enrollmentId: id, stepIndex: 0,
      providerMessageId: "pm-1", trackingId: "tr-1", chatId: null, subject: "Olá Ana",
    });
    const list = await interactions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      kind: "email_sent", channel: "email", contactId: "c1", companyDomain: "acme.com", ownerEmail: A,
      enrollmentId: id, description: "Enviou o e-mail 1 da cadência Varejo", weak: false, suspectedBot: false,
    });
    const next = addBusinessDays(NOW, 2, S);
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: id, stepIndex: 1, attempt: 0 }, { scheduleTime: next });
    const e = await data(`enrollments/${id}`);
    expect(e).toMatchObject({ stepIndex: 1, status: "active" });
    expect(e!.nextRunAt.toDate().getTime()).toBe(next.getTime());
    expect((await data(`stepRuns/${id}_0`))!.state).toBe("done");
  });

  it("threads with the previous e-mail: replyTo and 'Re: <previous subject>'", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1, subject: "ignorado", threadWithPrevious: true })]);
    const f = fakeUnipile();
    await run(id, 0, f);
    await run(id, 1, f, addBusinessDays(NOW, 1, S));
    const p = f.sendEmail.mock.calls[1][0] as { replyTo: string; subject: string; trackingLabel: string };
    expect(p.replyTo).toBe("pm-1");
    expect(p.subject).toBe("Re: Olá Ana");
    expect(p.trackingLabel).toBe(`${id}:1`);
    expect((await interactions()).map((i) => i.description)).toContain("Enviou o e-mail 2 da cadência Varejo");
  });

  it("contact without e-mail -> skipped and advances", async () => {
    const id = await enroll([email(), invite()], { email: null });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("skipped");
    expect(sends(f)).toBe(0);
    expect((await interactions())[0]).toMatchObject({ kind: "step_skipped" });
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
  });
});

describe("executeStep: guards", () => {
  it("step queued before a reply does not send after the reply", async () => {
    const id = await enroll([email(), email()]);
    await stopEnrollment(id, "resposta", A, NOW); // the reply arrives before the queued task runs
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("noop");
    expect(anyCall(f)).toBe(0);
    expect(await data(`stepRuns/${id}_0`)).toBeUndefined();
  });

  it("stale task for another stepIndex is a noop", async () => {
    const id = await enroll([email(), email()]);
    const f = fakeUnipile();
    expect(await run(id, 1, f)).toBe("noop");
    expect(anyCall(f)).toBe(0);
  });

  it("contact put in doNotContact after enrollment: nothing sent, stopped with nao_contatar", async () => {
    const id = await enroll([email(), email()]);
    await db.doc("doNotContact/email:ana@acme.com").set({ key: "email:ana@acme.com" });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("noop");
    expect(anyCall(f)).toBe(0);
    expect(await data(`enrollments/${id}`)).toMatchObject({ status: "stopped", endReason: "nao_contatar" });
  });

  it("disqualified or cadenceBlocked contacts are stopped too", async () => {
    const id = await enroll([email()]);
    await db.doc("contacts/c1").update({ cadenceBlocked: "nao_contatar" });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("noop");
    expect(await data(`enrollments/${id}`)).toMatchObject({ status: "stopped", endReason: "nao_contatar" });
    expect(anyCall(f)).toBe(0);
  });

  it("company reassigned from a to b mid-cadence: the next step uses b's account", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1 })]);
    const f = fakeUnipile();
    await run(id, 0, f);
    await setCompanyOwner("acme.com", B, NOW, "reassign");
    await run(id, 1, f, addBusinessDays(NOW, 1, S));
    expect((f.sendEmail.mock.calls[0][0] as { accountId: string }).accountId).toBe("a-mail");
    expect((f.sendEmail.mock.calls[1][0] as { accountId: string }).accountId).toBe("b-mail");
    expect((f.sendEmail.mock.calls[1][0] as { bodyHtml: string }).bodyHtml).toContain("aqui é Bruno");
    expect((await data(`sentMessages/${id}_1`))!.ownerEmail).toBe(B);
  });

  it("Saturday -> rescheduled to Monday 09:00", async () => {
    const id = await enroll([email()]);
    const f = fakeUnipile();
    const saturday = new Date("2026-12-12T13:00:00Z");
    expect(await run(id, 0, f, saturday)).toBe("rescheduled");
    const monday = new Date("2026-12-14T12:00:00Z");
    expect(enqueue).toHaveBeenCalledWith({ enrollmentId: id, stepIndex: 0, attempt: 0 }, { scheduleTime: monday });
    expect(anyCall(f)).toBe(0);
    // ruling C: hours are checked before any quota is touched
    expect((await db.collection("accountUsage").get()).size).toBe(0);
    expect((await data("unipileAccounts/a-mail"))!.nextActionAt).toBeNull();
  });

  it("owner without an ok account -> paused conta_desconectada (waiting)", async () => {
    await account("a-mail", A, "GOOGLE", "disconnected");
    const id = await enroll([email()]);
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("waiting");
    expect(await data(`enrollments/${id}`)).toMatchObject({ status: "paused", pauseReason: "conta_desconectada" });
    expect(anyCall(f)).toBe(0);
  });
});

describe("executeStep: idempotency", () => {
  it("same payload executed twice -> a single send", async () => {
    const id = await enroll([email(), email()]);
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("sent");
    expect(await run(id, 0, f)).toBe("noop");
    expect(f.sendEmail).toHaveBeenCalledTimes(1);
    expect(await interactions()).toHaveLength(1);
  });

  it("two concurrent deliveries of the same step -> a single send", async () => {
    const id = await enroll([invite(), message()]);
    const f = fakeUnipile();
    const results = await Promise.all([run(id, 0, f), run(id, 0, f)]);
    expect(f.sendInvitation).toHaveBeenCalledTimes(1);
    // the loser is 'rescheduled' (claim busy) or 'noop' (winner already advanced), never a send
    expect(results.filter((r) => r === "sent")).toHaveLength(1);
    expect(results.filter((r) => r !== "sent")[0]).toMatch(/^(rescheduled|noop)$/);
    expect(await interactions()).toHaveLength(1);
    expect((await db.collection("sentMessages").get()).size).toBe(1);
  });

  it("run already done but advance lost: does not resend, finishes the advance once", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1 })]);
    await db.doc(`stepRuns/${id}_0`).set({ state: "done", startedAt: Timestamp.fromDate(NOW) });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("noop");
    expect(anyCall(f)).toBe(0);
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
    expect(await run(id, 0, f)).toBe("noop");
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("run 'running' for less than 10 minutes -> no send, retried later", async () => {
    const id = await enroll([invite(), message()]);
    await db.doc(`stepRuns/${id}_0`).set({ state: "running", startedAt: Timestamp.fromDate(NOW) });
    const f = fakeUnipile();
    expect(await run(id, 0, f, new Date(NOW.getTime() + 60_000))).toBe("rescheduled");
    expect(anyCall(f)).toBe(0);
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 0, attempt: 0 },
      { scheduleTime: new Date(NOW.getTime() + 600_000) },
    );
  });

  it("stale 'running' LinkedIn run -> step_skipped and advance, never resent", async () => {
    const id = await enroll([invite(), message({ delayBusinessDays: 1 })]);
    await db.doc(`stepRuns/${id}_0`).set({ state: "running", startedAt: Timestamp.fromDate(NOW) });
    const f = fakeUnipile();
    expect(await run(id, 0, f, new Date(NOW.getTime() + 11 * 60_000))).toBe("skipped");
    expect(anyCall(f)).toBe(0);
    expect((await interactions())[0]).toMatchObject({ kind: "step_skipped" });
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
  });

  it("stale 'running' e-mail run -> resent with the same Idempotency-Key", async () => {
    const id = await enroll([email(), email()]);
    await db.doc(`stepRuns/${id}_0`).set({ state: "running", startedAt: Timestamp.fromDate(NOW) });
    const f = fakeUnipile();
    expect(await run(id, 0, f, new Date(NOW.getTime() + 11 * 60_000))).toBe("sent");
    expect((f.sendEmail.mock.calls[0][0] as { idempotencyKey: string }).idempotencyKey).toBe(`${id}:0`);
  });
});

describe("executeStep: LinkedIn", () => {
  it("invites (no note) and stores the provider id", async () => {
    const id = await enroll([invite(), message({ delayBusinessDays: 1 })]);
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("sent");
    expect(f.getUserProfile).toHaveBeenCalledWith("a-li", "ana-souza");
    expect(f.sendInvitation).toHaveBeenCalledWith("a-li", "prov-1");
    expect((await data("contacts/c1"))!.linkedinProviderId).toBe("prov-1");
    expect((await interactions())[0]).toMatchObject({
      kind: "invite_sent", channel: "linkedin", description: "Enviou convite de conexão no LinkedIn",
    });
    expect(await data(`sentMessages/${id}_0`)).toMatchObject({ channel: "linkedin_invite", accountId: "a-li" });
  });

  it("invite to an existing connection -> skipped ('Já era conexão') and next step scheduled", async () => {
    const id = await enroll([invite(), message({ delayBusinessDays: 1 })]);
    const f = fakeUnipile({
      getUserProfile: vi.fn(async () => ({ providerId: "prov-1", publicIdentifier: "ana", isRelationship: true })),
    });
    expect(await run(id, 0, f)).toBe("skipped");
    expect(f.sendInvitation).not.toHaveBeenCalled();
    expect((await interactions())[0]).toMatchObject({ kind: "step_skipped", description: "Já era conexão" });
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 1, attempt: 0 },
      { scheduleTime: addBusinessDays(NOW, 1, S) },
    );
  });

  it("invite quota exhausted -> rescheduled to retryAt, step not marked", async () => {
    const id = await enroll([invite(), message()]);
    await db.doc("accountUsage/a-li_2026-12-08").set({ invite: 15 });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("rescheduled");
    expect(f.sendInvitation).not.toHaveBeenCalled();
    const wednesday0900 = new Date("2026-12-09T12:00:00Z");
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 0, attempt: 0 },
      { scheduleTime: wednesday0900 },
    );
    expect(await data(`stepRuns/${id}_0`)).toBeUndefined();
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(0);
    // the invite cap is checked before the profile view: a denied step views nothing
    expect(f.getUserProfile).not.toHaveBeenCalled();
    expect((await data("accountUsage/a-li_2026-12-08"))!.profile_view).toBeUndefined();
  });

  it("message quota exhausted -> rescheduled without viewing the profile", async () => {
    const id = await enroll([message()]);
    await db.doc("accountUsage/a-li_2026-12-08").set({ message: 40 });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("rescheduled");
    expect(f.getUserProfile).not.toHaveBeenCalled();
    expect((await data("accountUsage/a-li_2026-12-08"))!.profile_view).toBeUndefined();
  });

  it("invite retried after a view reuses the stored provider id and relationship (no second view)", async () => {
    const id = await enroll([invite(), message()], { linkedinProviderId: "prov-9" });
    await db.doc(`enrollments/${id}`).update({ linkedinRelationship: false });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("sent");
    expect(f.getUserProfile).not.toHaveBeenCalled();
    expect(f.sendInvitation).toHaveBeenCalledWith("a-li", "prov-9");
  });

  it("message without connection: waiting on the 3rd business day, skipped on the 11th", async () => {
    const id = await enroll([invite(), message({ delayBusinessDays: 3 })]);
    const f = fakeUnipile();
    await run(id, 0, f);
    enqueue.mockClear();
    const day3 = addBusinessDays(NOW, 3, S);
    expect(await run(id, 1, f, day3)).toBe("waiting");
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 1, attempt: 0 },
      { scheduleTime: addBusinessDays(day3, 1, S) },
    );
    expect(await data(`stepRuns/${id}_1`)).toBeUndefined();
    expect(await run(id, 1, f, addBusinessDays(NOW, 5, S))).toBe("waiting");
    // waiting cycles reuse the invite step's view: one view so far
    expect(f.getUserProfile).toHaveBeenCalledTimes(1);
    expect(await run(id, 1, f, addBusinessDays(NOW, 11, S))).toBe("skipped");
    expect(f.getUserProfile).toHaveBeenCalledTimes(2); // one last look at the deadline
    expect(f.startChat).not.toHaveBeenCalled();
    expect((await data(`enrollments/${id}`))!.status).toBe("completed");
  });

  it("message after invite_accepted -> startChat with the rendered text", async () => {
    const id = await enroll([message()], { linkedinProviderId: "prov-9" });
    await db.collection("interactions").add({ kind: "invite_accepted", contactId: "c1" });
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("sent");
    expect(f.getUserProfile).not.toHaveBeenCalled();
    expect(f.startChat).toHaveBeenCalledWith("a-li", "prov-9", "Oi Ana");
    expect(await data(`sentMessages/${id}_0`)).toMatchObject({ chatId: "chat-1", channel: "linkedin_message" });
    expect((await interactions()).find((i) => i.kind === "linkedin_message_sent")).toBeTruthy();
  });

  it("comment without a recent post -> skipped", async () => {
    const id = await enroll([comment()], { linkedinProviderId: "prov-1" });
    const f = fakeUnipile({
      listUserPosts: vi.fn(async () => [{ socialId: "old", date: "2026-10-01T10:00:00Z" }]),
    });
    expect(await run(id, 0, f)).toBe("skipped");
    expect(f.listUserPosts).toHaveBeenCalledWith("a-li", "prov-1", 5);
    expect(f.commentPost).not.toHaveBeenCalled();
  });

  it("comment on the most recent post", async () => {
    const id = await enroll([comment()], { linkedinProviderId: "prov-1" });
    const f = fakeUnipile({
      listUserPosts: vi.fn(async () => [
        { socialId: "older", date: "2026-12-01T10:00:00Z" },
        { socialId: "newest", date: "2026-12-07T10:00:00Z" },
      ]),
    });
    expect(await run(id, 0, f)).toBe("sent");
    expect(f.commentPost).toHaveBeenCalledWith("a-li", "newest", "Ótimo post!");
    expect((await interactions())[0]).toMatchObject({ kind: "comment_posted" });
  });
});

describe("executeStep: manual steps and completion", () => {
  it("call step -> open SdrTask, no next step scheduled", async () => {
    const id = await enroll([{ channel: "call", delayBusinessDays: 0, body: "Ligar para {{primeiro_nome}}" }, email()]);
    const f = fakeUnipile();
    expect(await run(id, 0, f)).toBe("manual");
    const tasks = (await db.collection("sdrTasks").get()).docs.map((d) => d.data());
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      ownerEmail: A, contactId: "c1", companyDomain: "acme.com", enrollmentId: id, stepIndex: 0, kind: "call",
      instructions: "Ligar para Ana", status: "open", note: null, doneAt: null,
    });
    expect(tasks[0].dueAt.toDate().getTime()).toBe(NOW.getTime());
    expect(enqueue).not.toHaveBeenCalled();
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(0);
    expect((await interactions())[0]).toMatchObject({ kind: "call_task_created", channel: "phone" });
    expect(await run(id, 0, f)).toBe("noop");
    expect((await db.collection("sdrTasks").get()).size).toBe(1);
  });

  it("last step -> enrollment completed and activeCadenceCount decremented", async () => {
    const id = await enroll([email()]);
    expect((await data("companies/acme.com"))!.activeCadenceCount).toBe(1);
    expect(await run(id, 0, fakeUnipile())).toBe("sent");
    expect(await data(`enrollments/${id}`)).toMatchObject({ status: "completed", endReason: "concluida" });
    expect((await data("companies/acme.com"))!.activeCadenceCount).toBe(0);
    expect((await data("contacts/c1"))!.activeEnrollmentId).toBeNull();
  });

  it("advanceEnrollment moves to the next step or completes", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1 })]);
    expect(await advanceEnrollment(id, NOW)).toBe("scheduled");
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
    expect(await advanceEnrollment(id, NOW)).toBe("completed");
    expect(await advanceEnrollment(id, NOW)).toBe("noop");
  });
});

describe("executeStep: Unipile errors", () => {
  it("429 -> rescheduled to retryAfter, claim released", async () => {
    const id = await enroll([email()]);
    const f = fakeUnipile({ sendEmail: vi.fn(async () => { throw new UnipileError(429, "x", 120); }) });
    expect(await run(id, 0, f)).toBe("rescheduled");
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 0, attempt: 0 },
      { scheduleTime: new Date(NOW.getTime() + 120_000) },
    );
    expect(await data(`stepRuns/${id}_0`)).toBeUndefined();
  });

  it("cannot_resend_yet without retryAfter -> +1 business hour", async () => {
    const id = await enroll([invite()]);
    const f = fakeUnipile({
      sendInvitation: vi.fn(async () => { throw new UnipileError(422, "x", null, "cannot_resend_yet"); }),
    });
    expect(await run(id, 0, f)).toBe("rescheduled");
    expect(enqueue).toHaveBeenCalledWith(
      { enrollmentId: id, stepIndex: 0, attempt: 0 },
      { scheduleTime: new Date(NOW.getTime() + 3_600_000) },
    );
  });

  it("bad_response -> treated as sent, never retried", async () => {
    const id = await enroll([email()]);
    const f = fakeUnipile({
      sendEmail: vi.fn(async () => { throw new UnipileError(200, "x", null, "bad_response"); }),
    });
    expect(await run(id, 0, f)).toBe("sent");
    expect((await data(`sentMessages/${id}_0`))!.providerMessageId).toBeNull();
    expect((await data(`enrollments/${id}`))!.status).toBe("completed");
  });

  it("timeout on a LinkedIn send -> treated as sent; on e-mail -> rethrown, claim released with the failure counted", async () => {
    const id = await enroll([invite()]);
    const timeout = () => { throw new UnipileError(0, "x", null, "timeout"); };
    expect(await run(id, 0, fakeUnipile({ sendInvitation: vi.fn(async () => timeout()) }))).toBe("sent");
    expect((await interactions())[0]).toMatchObject({ kind: "invite_sent" });

    await db.doc("contacts/c1").update({ activeEnrollmentId: null });
    const id2 = await enroll([email()]);
    await expect(run(id2, 0, fakeUnipile({ sendEmail: vi.fn(async () => timeout()) }))).rejects.toThrow();
    expect(await data(`stepRuns/${id2}_0`)).toMatchObject({ state: "released", failures: 1 }); // claimable again
  });

  it("other error: rethrown; on the last Cloud Tasks attempt -> step_skipped and advance", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1 })]);
    const boom = vi.fn(async () => { throw new UnipileError(500, "x"); });
    expect(await run(id, 0, fakeUnipile({ sendEmail: boom }), NOW, true)).toBe("skipped");
    expect((await interactions())[0]).toMatchObject({ kind: "step_skipped" });
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
  });

  it("a send that keeps failing is skipped after 3 failed sends, however it was requeued", async () => {
    const id = await enroll([email(), email({ delayBusinessDays: 1 })]);
    const boom = vi.fn(async () => { throw new UnipileError(500, "x"); });
    const f = fakeUnipile({ sendEmail: boom });
    const lastScheduled = () => enqueue.mock.calls.at(-1)![1].scheduleTime;
    const secondsLater = (t: Date) => new Date(t.getTime() + 5_000);

    // 1st send fails; Cloud Tasks retries seconds later and is refused by the spacing the failure reserved
    await expect(run(id, 0, f, NOW)).rejects.toThrow();
    expect(await run(id, 0, f, secondsLater(NOW))).toBe("rescheduled");
    expect(await data(`stepRuns/${id}_0`)).toMatchObject({ state: "released", failures: 1 });
    // the requeued task (retry count back at 0) runs at its time: 2nd failure, same dance
    const t2 = lastScheduled();
    await expect(run(id, 0, f, t2)).rejects.toThrow();
    expect(await run(id, 0, f, secondsLater(t2))).toBe("rescheduled");
    // 3rd failure on a non-final delivery -> skipped and advanced
    expect(await run(id, 0, f, lastScheduled())).toBe("skipped");

    expect(boom).toHaveBeenCalledTimes(3);
    expect((await data("accountUsage/a-mail_2026-12-08"))!.email).toBe(3);
    expect((await interactions()).map((i) => i.kind)).toEqual(["step_skipped"]);
    expect((await data(`enrollments/${id}`))!.stepIndex).toBe(1);
  });

  it("textToHtml keeps trailing punctuation and quotes outside the link", () => {
    expect(textToHtml('Veja https://x.io/case. Ou "https://y.io"!')).toBe(
      'Veja <a href="https://x.io/case">https://x.io/case</a>. Ou &quot;<a href="https://y.io">https://y.io</a>&quot;!',
    );
  });
});
