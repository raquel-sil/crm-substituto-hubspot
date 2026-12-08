import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { dncKeys, type Contact, type Settings, type Enrollment, type ReplyAlert, type ReplyCategory, type Role, type SentMessage } from "@crm/shared";
import { requireUser } from "../auth/roles";
import { REGION, UNIPILE_API_KEY, UNIPILE_DSN } from "../config";
import { isBlocked } from "../jobs/cadenceStep";
import { nextBusinessMoment } from "../domain/businessTime";
import { decideReplyAction } from "../domain/replyRules";
import { enqueueStep } from "../jobs/stepQueue";
import { createUnipileClient, type UnipileClient } from "../integrations/unipile";
import { db, getSettings } from "./firestore";
import { applyPlan, toStored, type InboundDeps, type InboundEvent, type Plan } from "./inbound";
import { recordInteraction } from "./interactions";
import { sdrTaskRef } from "./sdrTasks";
import { textToHtml } from "./stepActions";

type Actor = { email: string; role: Role };
type Status = ReplyAlert["status"];

const ALREADY_HANDLED = "Este alerta já foi tratado";
const BLOCKED_CONTACT =
  "Este contato não pode mais receber mensagens (desqualificado, bloqueado ou na lista de não contatar)";
const bad = (msg: string) => new HttpsError("invalid-argument", msg);
const alertRef = (id: string) => db.doc(`replyAlerts/${id}`);

const text = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw bad(`${name} obrigatório`);
  return v.trim();
};

async function loadAlert(actor: Actor, alertId: unknown): Promise<{ id: string; alert: ReplyAlert }> {
  if (typeof alertId !== "string" || !alertId) throw bad("alertId obrigatório");
  const snap = await alertRef(alertId).get();
  if (!snap.exists) throw new HttpsError("not-found", "Alerta não encontrado");
  const alert = snap.data() as ReplyAlert;
  if (actor.role !== "master" && alert.ownerEmail !== actor.email) {
    throw new HttpsError("permission-denied", "Só o dono do alerta (ou o master) pode fazer isso");
  }
  return { id: alertId, alert };
}

/**
 * Atomically moves the alert out of 'pending' (one winner among concurrent actions). `from` lists
 * the statuses that may be claimed; the alert as read inside the transaction is returned.
 */
async function claim(
  id: string,
  to: "answering" | "reclassifying" | "phone",
  from: Status[],
  actor: Actor,
  now: Date,
  extra: (tx: FirebaseFirestore.Transaction, alert: ReplyAlert) => void = () => {},
): Promise<ReplyAlert> {
  return db.runTransaction(async (tx) => {
    const alert = (await tx.get(alertRef(id))).data() as ReplyAlert | undefined;
    if (!alert) throw new HttpsError("not-found", "Alerta não encontrado");
    if (!from.includes(alert.status)) throw new HttpsError("failed-precondition", ALREADY_HANDLED);
    tx.update(alertRef(id), {
      status: to,
      ...(to !== "phone" ? { claimedAt: Timestamp.fromDate(now) } : {}),
      ...(to === "phone" ? { handledBy: actor.email, handledAt: Timestamp.fromDate(now) } : {}),
    });
    extra(tx, alert);
    return alert;
  });
}

/** Returns a claimed alert to 'pending' after a failure (only if it is still ours). */
async function release(id: string, from: Status): Promise<void> {
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(alertRef(id));
    if (snap.data()?.status === from) tx.update(alertRef(id), { status: "pending" });
  });
}

export interface AnswerDeps {
  unipile: UnipileClient;
}

export async function answerReplyAlertImpl(
  actor: Actor,
  input: { alertId?: unknown; text?: unknown },
  deps: AnswerDeps,
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const body = text(input?.text, "text");
  const { id, alert: alert0 } = await loadAlert(actor, input?.alertId);
  // Revalidated at send time (global constraint): the lead may have opted out after the alert was raised.
  const target = (await db.doc(`contacts/${alert0.contactId}`).get()).data() as Contact | undefined;
  if (!target) throw new HttpsError("not-found", "Contato não encontrado");
  if (await isBlocked(target)) throw new HttpsError("failed-precondition", BLOCKED_CONTACT);
  // The pending check and the status write are one transaction: only one action can win.
  const alert = await claim(id, "answering", ["pending"], actor, now);

  let providerMessageId: string | null = null;
  let trackingId: string | null = null;
  let subject: string | null = null;
  try {
    const contact = (await db.doc(`contacts/${alert.contactId}`).get()).data() as Contact | undefined;
    if (alert.channel === "email") {
      const to = contact?.email?.trim();
      if (!to) throw new HttpsError("failed-precondition", "Contato sem e-mail");
      const base = alert.subject ?? "";
      subject = /^re:/i.test(base) ? base : `Re: ${base}`;
      const r = await deps.unipile.sendEmail({
        accountId: alert.accountId,
        to: { identifier: to, displayName: `${contact?.firstName ?? ""} ${contact?.lastName ?? ""}`.trim() },
        subject,
        bodyHtml: textToHtml(body),
        replyTo: alert.inboundId,
        trackingLabel: `reply:${id}`,
        idempotencyKey: `reply_${id}`,
      });
      providerMessageId = r.providerMessageId;
      trackingId = r.trackingId;
    } else {
      if (!alert.chatId) throw new HttpsError("failed-precondition", "Conversa do LinkedIn não identificada");
      const r = await deps.unipile.sendChatMessage(alert.chatId, body);
      providerMessageId = r.messageId;
    }
  } catch (err) {
    await release(id, "answering");
    if (err instanceof HttpsError) throw err;
    logger.error("reply send failed", { alertId: id, error: (err as Error).message });
    throw new HttpsError("internal", "Não foi possível enviar a resposta. Tente novamente.");
  }

  const sent: SentMessage = {
    channel: alert.channel === "email" ? "email" : "linkedin_message",
    accountId: alert.accountId,
    ownerEmail: alert.ownerEmail,
    contactId: alert.contactId,
    enrollmentId: alert.enrollmentId ?? "",
    stepIndex: -1, // a manual reply, outside any cadence step
    providerMessageId,
    trackingId,
    chatId: alert.chatId,
    subject,
    sentAt: Timestamp.fromDate(now),
  };
  await db.runTransaction(async (tx) => {
    tx.set(db.doc(`sentMessages/reply_${id}`), sent);
    tx.update(alertRef(id), { status: "answered", handledBy: actor.email, handledAt: Timestamp.fromDate(now) });
  });
  return { ok: true };
}

/**
 * Reopens an enrollment that the real-reply stop closed, at its current step, when the reply turns
 * out not to be real (absence: it is paused next; automatic reply: it resumes at `resumeAt`).
 * Only when the contact is not disqualified, blocked or on doNotContact and has no other active
 * enrollment. The step's SdrTask cancelled by the stop is opened again, so a manual step is not
 * skipped. With `resume`, the step runs at the later of `now` and the time it was scheduled for
 * when the stop hit (stoppedNextRunAt: step N's send plus the pending step's delay), through
 * nextBusinessMoment; nextRunAt is written in the same transaction (the sweeper recovers a lost
 * enqueue) and a 'cadence_resumed' interaction is recorded. Returns the step and its time, or null
 * when nothing was reopened.
 */
async function reopenStopped(
  enrollmentId: string,
  contactId: string,
  now: Date,
  resume: { settings: Settings } | null,
): Promise<{ stepIndex: number; at: Date | null } | null> {
  return db.runTransaction(async (tx) => {
    const eRef = db.doc(`enrollments/${enrollmentId}`);
    const cRef = db.doc(`contacts/${contactId}`);
    const [eSnap, cSnap] = await Promise.all([tx.get(eRef), tx.get(cRef)]);
    const e = eSnap.data() as Enrollment | undefined;
    const c = cSnap.data() as Contact | undefined;
    if (!e || !c || e.status !== "stopped" || e.endReason !== "resposta") return null;
    if (c.status === "desqualificado" || c.cadenceBlocked || c.activeEnrollmentId) return null;
    const dnc = await Promise.all(
      dncKeys({ email: c.email, linkedinSlug: c.linkedinSlug }).map((k) => tx.get(db.doc(`doNotContact/${k}`))),
    );
    if (dnc.some((s) => s.exists)) return null;
    const companyRef = db.doc(`companies/${e.companyDomain}`);
    const taskRef = sdrTaskRef(enrollmentId, e.stepIndex);
    const [company, task] = await Promise.all([tx.get(companyRef), tx.get(taskRef)]);
    const scheduled = e.stoppedNextRunAt?.toDate().getTime() ?? 0;
    const resumeAt = resume
      ? nextBusinessMoment(new Date(Math.max(now.getTime(), scheduled)), resume.settings)
      : null;
    tx.update(eRef, {
      status: "active",
      endReason: null,
      stoppedNextRunAt: null,
      ...(resumeAt ? { nextRunAt: Timestamp.fromDate(resumeAt) } : {}),
      updatedAt: Timestamp.fromDate(now),
    });
    tx.update(cRef, { activeEnrollmentId: enrollmentId });
    if (company.exists) tx.update(companyRef, { activeCadenceCount: FieldValue.increment(1) });
    if (task.exists && task.data()!.status === "cancelled") tx.update(taskRef, { status: "open", doneAt: null });
    if (resumeAt) {
      await recordInteraction(
        {
          at: now,
          kind: "cadence_resumed",
          contactId,
          companyDomain: e.companyDomain,
          ownerEmail: e.ownerEmail ?? c.ownerEmail ?? "",
          enrollmentId,
          details: { cadenceName: e.cadenceName },
        },
        tx,
      );
    }
    return { stepIndex: e.stepIndex, at: resumeAt };
  });
}

/** Reclassified categories never reach the 'real' branch, the only one that uses deps. */
const NO_REAL_DEPS = {} as InboundDeps;

export async function reclassifyReplyAlertImpl(
  actor: Actor,
  input: { alertId?: unknown; category?: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const category = input?.category;
  if (category !== "negativa" && category !== "ausencia" && category !== "automatica") {
    throw bad("category inválida");
  }
  const { id } = await loadAlert(actor, input?.alertId);
  // Single winner, like answer. A claim left by a crash is returned to pending by engineTick after 15 minutes.
  const alert = await claim(id, "reclassifying", ["pending"], actor, now);
  try {
    const s = await getSettings();
    const contact = (await db.doc(`contacts/${alert.contactId}`).get()).data() as Contact | undefined;
    if (!contact) throw new HttpsError("not-found", "Contato não encontrado");
    if (category === "automatica") {
      // Not a real reply: the cadence that the real-reply branch stopped continues at the same step.
      if (alert.enrollmentId) {
        const r = await reopenStopped(alert.enrollmentId, alert.contactId, now, { settings: s });
        if (r?.at) await enqueueStep(alert.enrollmentId, r.stepIndex, r.at);
      }
    } else {
      if (category === "ausencia" && alert.enrollmentId) await reopenStopped(alert.enrollmentId, alert.contactId, now, null);
      const enrollment = alert.enrollmentId
        ? (((await db.doc(`enrollments/${alert.enrollmentId}`).get()).data() as Enrollment | undefined) ?? null)
        : null;
      const classification = { category: category as ReplyCategory, returnDate: null };
      const plan: Plan = {
        classification,
        enrollmentId: alert.enrollmentId,
        ownerEmail: alert.ownerEmail,
        decision: toStored(decideReplyAction(classification, enrollment, now, s)),
      };
      const evt: InboundEvent = {
        channel: alert.channel,
        accountId: alert.accountId,
        inboundId: alert.inboundId,
        fromIdentifier: "",
        text: alert.text,
        subject: alert.subject ?? undefined,
        chatId: alert.chatId ?? undefined,
        senderIsAccountOwner: false,
      };
      // Same apply code as inbound; ids derive from the alert id (= the inbound key), so redoing is safe.
      await applyPlan(evt, alert.contactId, contact, plan, NO_REAL_DEPS, s, now);
    }
    await db.runTransaction(async (tx) => {
      const ref = db.doc(`replyCorrections/${id}`);
      if (!(await tx.get(ref)).exists) {
        tx.create(ref, {
          text: alert.text,
          from: alert.category,
          to: category,
          by: actor.email,
          createdAt: Timestamp.fromDate(now),
        });
      }
      tx.update(alertRef(id), { status: "reclassified", handledBy: actor.email, handledAt: Timestamp.fromDate(now) });
    });
  } catch (err) {
    await release(id, "reclassifying");
    throw err;
  }
  return { ok: true };
}

export async function handleReplyByPhoneImpl(
  actor: Actor,
  input: { alertId?: unknown; note?: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const note = text(input?.note, "note");
  const { id } = await loadAlert(actor, input?.alertId);
  await claim(id, "phone", ["pending"], actor, now, (tx, alert) => {
    tx.create(db.collection("contacts").doc(alert.contactId).collection("history").doc(), {
      type: "call",
      occurredAt: Timestamp.fromDate(now),
      body: note,
      hubspotId: "",
      createdBy: actor.email,
      alertId: id,
    });
  });
  return { ok: true };
}

const opts = { region: REGION };

export const answerReplyAlert = onCall({ ...opts, secrets: [UNIPILE_DSN, UNIPILE_API_KEY] }, async (req) =>
  answerReplyAlertImpl(await requireUser(req), req.data ?? {}, {
    unipile: createUnipileClient(UNIPILE_DSN.value(), UNIPILE_API_KEY.value()),
  }),
);
export const reclassifyReplyAlert = onCall(opts, async (req) =>
  reclassifyReplyAlertImpl(await requireUser(req), req.data ?? {}),
);
export const handleReplyByPhone = onCall(opts, async (req) =>
  handleReplyByPhoneImpl(await requireUser(req), req.data ?? {}),
);
