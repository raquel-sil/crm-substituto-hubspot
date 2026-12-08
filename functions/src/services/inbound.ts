import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { dncKeys, type Contact, type Enrollment, type ReplyAlert, type Settings } from "@crm/shared";
import { addBusinessHours } from "../domain/businessTime";
import { decideReplyAction, type ReplyClassification, type ReplyDecision } from "../domain/replyRules";
import { createReplyClassifier } from "../integrations/gemini";
import { recomputeCompanyFlags } from "./companyFlags";
import { pauseEnrollment, stopEnrollment } from "./enrollment";
import { db, getSettings } from "./firestore";
import { recordInteraction } from "./interactions";
import { onQualifiedEngagement, type PhoneDeps } from "./phone";

export type InboundEvent = {
  channel: "email" | "linkedin";
  accountId: string;
  inboundId: string;
  /** E-mail address (email) or Unipile provider id (linkedin) of the sender. */
  fromIdentifier: string;
  text: string;
  subject?: string;
  chatId?: string;
  inReplyTo?: string;
  /** The SDR's own outbound message echoed back by Unipile: never a lead reply. */
  senderIsAccountOwner: boolean;
};

export interface InboundDeps {
  /** Defaults to the Vertex AI classifier (client built lazily on first call). */
  classifier?: { classify(input: { text: string; subject?: string | null; now: Date }): Promise<ReplyClassification> };
  onQualifiedEngagement: typeof onQualifiedEngagement;
  /** Apollo client and webhook token, passed through to onQualifiedEngagement (Task 10 wires the real ones). */
  phone: PhoneDeps;
}

const SYSTEM = "system";
/**
 * A message is a lead reply only when the contact has an active or paused enrollment, or one that
 * ended within this many days. Older or never-enrolled contacts (e.g. HubSpot customers) only get a
 * "Mensagem recebida" interaction: no Gemini, phone request, alert or disqualification.
 */
export const REPLY_WINDOW_DAYS = 90;
let defaultClassifier: ReturnType<typeof createReplyClassifier> | undefined;
const isAlreadyExists = (e: unknown) => (e as { code?: unknown }).code === 6;

async function findContact(e: InboundEvent): Promise<{ id: string; c: Contact } | null> {
  const q =
    e.channel === "email"
      ? db.collection("contacts").where("email", "==", e.fromIdentifier.trim().toLowerCase())
      : db.collection("contacts").where("linkedinProviderId", "==", e.fromIdentifier);
  const snap = await q.limit(1).get();
  return snap.empty ? null : { id: snap.docs[0].id, c: snap.docs[0].data() as Contact };
}

/** True when the CRM reached the contact recently enough for a message to count as a lead reply. */
async function inCadenceContext(contactId: string, c: Contact, now: Date): Promise<boolean> {
  if (c.activeEnrollmentId) return true;
  const since = now.getTime() - REPLY_WINDOW_DAYS * 86_400_000;
  const snap = await db.collection("enrollments").where("contactId", "==", contactId).get();
  return snap.docs.some((d) => {
    const e = d.data() as Enrollment;
    if (e.status === "active" || e.status === "paused") return true;
    return e.updatedAt instanceof Timestamp && e.updatedAt.toMillis() >= since;
  });
}

async function createOnce(ref: FirebaseFirestore.DocumentReference, data: object) {
  try {
    await ref.create(data);
  } catch (err) {
    if (!isAlreadyExists(err)) throw err;
  }
}

const notifyOnce = (id: string, to: string, kind: "ooo_limit" | "reply_received", message: string) =>
  createOnce(db.doc(`notifications/${id}`), { to, kind, message, read: false, createdAt: FieldValue.serverTimestamp() });

/** Doc-id-safe key of one inbound message; every deterministic id below derives from it. */
const inboundKey = (e: InboundEvent) => `${e.channel}_${encodeURIComponent(e.inboundId)}`;

/** Everything decided about a message, persisted on its marker before anything is applied. */
type StoredDecision =
  | { kind: "disqualify" }
  | { kind: "pause_ooo"; resumeAt: Timestamp }
  | { kind: "pause_ooo_limit" }
  | { kind: "real" };
export type Plan = {
  classification: ReplyClassification;
  enrollmentId: string | null;
  ownerEmail: string;
  decision: StoredDecision;
};

export const toStored = (d: ReplyDecision): StoredDecision =>
  d.kind === "pause_ooo" ? { kind: "pause_ooo", resumeAt: Timestamp.fromDate(d.resumeAt) } : d;

/**
 * Handles an inbound e-mail/LinkedIn message (Task 10 maps the Unipile webhooks onto InboundEvent).
 *
 * inbound/{channel}_{id} is a marker with a status: 'processing' while applying, 'done' at the end.
 * Redelivery of a 'done' message does nothing; any other status proceeds. The classification, the
 * resolved enrollment and the decision are stored on the marker before anything is applied, so a
 * retry (after a crash or error) never calls Gemini again and applies the same plan. Every write is
 * create-or-skip on a deterministic id (interactions, alert, notifications, doNotContact) or is
 * idempotent (stop/pause), so a retry adds no duplicates.
 */
export async function handleInbound(evt: InboundEvent, deps: InboundDeps, now: Date = new Date()): Promise<void> {
  if (evt.senderIsAccountOwner) return;
  const found = await findContact(evt);
  if (!found) {
    logger.info("inbound from unknown sender ignored", { channel: evt.channel, inboundId: evt.inboundId });
    return;
  }

  const marker = db.doc(`inbound/${inboundKey(evt)}`);
  const existing = await db.runTransaction(async (tx) => {
    const snap = await tx.get(marker);
    if (!snap.exists) {
      tx.create(marker, {
        status: "processing",
        channel: evt.channel,
        accountId: evt.accountId,
        contactId: found.id,
        at: Timestamp.fromDate(now),
      });
      return { done: false, plan: null as Plan | null };
    }
    const d = snap.data()!;
    return { done: d.status === "done", plan: (d.plan as Plan | undefined) ?? null };
  });
  if (existing.done) return;

  const s = await getSettings();
  let plan = existing.plan;
  if (!plan && !(await inCadenceContext(found.id, found.c, now))) {
    await recordInteraction({
      id: `inb_${inboundKey(evt)}_received`,
      at: now,
      kind: "message_received",
      channel: evt.channel,
      contactId: found.id,
      companyDomain: found.c.companyDomain,
      ownerEmail: found.c.ownerEmail ?? s.masterEmails[0] ?? SYSTEM,
      enrollmentId: null,
      details: { channel: evt.channel },
    });
    await marker.update({ status: "done", doneAt: Timestamp.fromDate(now) });
    return;
  }
  if (!plan) {
    const enrollmentId = found.c.activeEnrollmentId;
    const enrollment = enrollmentId
      ? (((await db.doc(`enrollments/${enrollmentId}`).get()).data() as Enrollment | undefined) ?? null)
      : null;
    const classification = await (deps.classifier ?? (defaultClassifier ??= createReplyClassifier())).classify({
      text: evt.text,
      subject: evt.subject ?? null,
      now,
    });
    const fresh: Plan = {
      classification,
      enrollmentId: enrollmentId ?? null,
      ownerEmail: found.c.ownerEmail ?? enrollment?.ownerEmail ?? s.masterEmails[0] ?? SYSTEM,
      decision: toStored(decideReplyAction(classification, enrollment, now, s)),
    };
    // First writer wins: two concurrent deliveries must apply the same plan.
    plan = await db.runTransaction(async (tx) => {
      const cur = (await tx.get(marker)).data()?.plan as Plan | undefined;
      if (cur) return cur;
      tx.update(marker, { plan: fresh });
      return fresh;
    });
  }

  await applyPlan(evt, found.id, found.c, plan, deps, s, now);
  await marker.update({ status: "done", doneAt: Timestamp.fromDate(now) });
}

export async function applyPlan(
  evt: InboundEvent,
  contactId: string,
  contact: Contact,
  plan: Plan,
  deps: InboundDeps,
  s: Settings,
  now: Date,
) {
  const { enrollmentId, ownerEmail, classification, decision } = plan;
  const key = inboundKey(evt);
  const base = { at: now, contactId, companyDomain: contact.companyDomain, ownerEmail, enrollmentId };
  const repliedKind = evt.channel === "email" ? "email_replied" : "linkedin_replied";
  const replied = () =>
    recordInteraction({ ...base, id: `inb_${key}_replied`, kind: repliedKind, channel: evt.channel, details: {} });

  switch (decision.kind) {
    case "disqualify": {
      // Block first, so no queued step can send after this point.
      await db.doc(`contacts/${contactId}`).update({ status: "desqualificado", cadenceBlocked: "nao_contatar" });
      for (const k of dncKeys({ email: contact.email, linkedinSlug: contact.linkedinSlug })) {
        await createOnce(db.doc(`doNotContact/${k}`), { key: k, reason: "negativa", createdAt: Timestamp.fromDate(now) });
      }
      if (enrollmentId) await stopEnrollment(enrollmentId, "negativa", SYSTEM, now);
      await recomputeCompanyFlags(contact.companyDomain);
      await replied();
      await recordInteraction({
        ...base,
        id: `inb_${key}_disqualified`,
        kind: "contact_disqualified",
        channel: "system",
        details: {},
      });
      return;
    }
    case "pause_ooo":
    case "pause_ooo_limit": {
      await replied();
      if (!enrollmentId) return; // no cadence to pause
      if (decision.kind === "pause_ooo") {
        // Pauses only an active enrollment; the oooResumes count is part of the same transaction.
        await pauseEnrollment(enrollmentId, "ausencia", SYSTEM, now, decision.resumeAt, true);
      } else {
        await pauseEnrollment(enrollmentId, "ausencia_limite", SYSTEM, now, null);
        await notifyOnce(
          `ooo_limit_${key}`,
          ownerEmail,
          "ooo_limit",
          `${contact.firstName} ${contact.lastName} avisou ausência de novo; a cadência foi pausada sem data de retomada`,
        );
      }
      return;
    }
    case "real": {
      if (enrollmentId) await stopEnrollment(enrollmentId, "resposta", SYSTEM, now);
      await replied();
      await deps.onQualifiedEngagement(contactId, "reply", now, deps.phone);
      const alert: ReplyAlert = {
        ownerEmail,
        contactId,
        companyDomain: contact.companyDomain,
        enrollmentId,
        channel: evt.channel,
        accountId: evt.accountId,
        text: evt.text,
        subject: evt.subject ?? null,
        inboundId: evt.inboundId,
        chatId: evt.chatId ?? null,
        category: classification.category,
        status: "pending",
        deadlineAt: Timestamp.fromDate(addBusinessHours(now, s.replyEscalationBusinessHours, s)),
        escalatedAt: null,
        handledBy: null,
        handledAt: null,
        createdAt: Timestamp.fromDate(now),
      };
      await createOnce(db.doc(`replyAlerts/${key}`), alert);
      await notifyOnce(
        `reply_${key}`,
        ownerEmail,
        "reply_received",
        `${contact.firstName} ${contact.lastName} respondeu; responda em até ${s.replyEscalationBusinessHours} horas úteis`,
      );
      return;
    }
  }
}
