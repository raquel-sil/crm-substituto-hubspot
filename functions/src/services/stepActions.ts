import { logger } from "firebase-functions/v2";
import type { CadenceStep, Contact, InteractionKind, SentMessage, Settings, UnipileAccount } from "@crm/shared";
import { addBusinessDays, addBusinessHours, nextBusinessMoment } from "../domain/businessTime";
import { renderTemplate, type TemplateVars } from "../domain/template";
import { UnipileError, type UnipileClient } from "../integrations/unipile";
import { checkAction, reserveAction, type ActionKind, type ReserveResult } from "./actionQuota";
import { db } from "./firestore";

/** What a send step needs; `reserved` flips once the step reserved its first action. */
export type StepContext = {
  enrollmentId: string;
  stepIndex: number;
  step: CadenceStep;
  contactId: string;
  contact: Contact;
  account: UnipileAccount;
  unipile: UnipileClient;
  vars: TemplateVars;
  settings: Settings;
  now: Date;
  rnd?: () => number;
  /** enrollment.linkedinRelationship: result of this enrollment's last profile view. */
  relationship?: boolean;
  reserved?: boolean;
  /** True once this run viewed the profile. */
  viewed?: boolean;
};

export type SentInfo = {
  providerMessageId: string | null;
  trackingId: string | null;
  chatId: string | null;
  subject: string | null;
};

export type ActionOutcome =
  | { kind: "sent"; interaction: InteractionKind; info: SentInfo }
  | { kind: "skipped"; reason: string }
  /** Run the same step again at `at` (the claim is released): quota, rate limit, waiting for connection. */
  | { kind: "retry"; at: Date; result: "rescheduled" | "waiting" };

export const SKIP = {
  noEmail: "E-mail não enviado: contato sem e-mail",
  noLinkedin: "Etapa do LinkedIn pulada: contato sem LinkedIn",
  alreadyConnected: "Já era conexão",
  noConnection: "Mensagem não enviada: sem conexão no LinkedIn",
  noRecentPost: "Comentário não feito: nenhum post nos últimos 30 dias",
  profileNotFound: "Etapa do LinkedIn pulada: perfil não encontrado",
} as const;

const RECENT_POST_MS = 30 * 86_400_000;
const NO_INFO: SentInfo = { providerMessageId: null, trackingId: null, chatId: null, subject: null };

const skip = (reason: string): ActionOutcome => ({ kind: "skipped", reason });
const hasLinkedin = (c: Contact) => !!c.linkedinSlug?.trim(); // same rule as enrollment (Task 8)

/** Escapes the plain-text template, keeps line breaks and turns URLs into links (tracked by Unipile). */
export function textToHtml(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const link = (m: string) => {
    const [, url, tail] = /^(.*?)((?:[.,;:!?)]|&quot;)*)$/.exec(m)!; // trailing punctuation stays outside
    return `<a href="${url}">${url}</a>${tail}`;
  };
  return esc.replace(/https?:\/\/[^\s<]+/g, link).replace(/\r?\n/g, "<br>");
}

const deniedOutcome = (r: ReserveResult, c: StepContext): ActionOutcome | null =>
  r.allowed ? null : { kind: "retry", at: nextBusinessMoment(r.retryAt, c.settings), result: "rescheduled" };

async function reserve(c: StepContext, kind: ActionKind): Promise<ActionOutcome | null> {
  const r = await reserveAction(c.account.accountId, kind, c.now, c.rnd, { followUp: c.reserved === true });
  if (r.allowed) c.reserved = true;
  return deniedOutcome(r, c);
}

/** Read-only check of the step's main action, before any profile view: a denied step views nothing. */
async function check(c: StepContext, kind: ActionKind): Promise<ActionOutcome | null> {
  return deniedOutcome(await checkAction(c.account.accountId, kind, c.now), c);
}

/** Unipile 429 / cannot_resend_yet -> retry at retryAfter (or +1 business hour); null for other errors. */
function rateLimited(err: unknown, c: StepContext): ActionOutcome | null {
  if (!(err instanceof UnipileError) || (err.status !== 429 && err.code !== "cannot_resend_yet")) return null;
  const at = err.retryAfterSeconds
    ? nextBusinessMoment(new Date(c.now.getTime() + err.retryAfterSeconds * 1000), c.settings)
    : addBusinessHours(c.now, 1, c.settings);
  return { kind: "retry", at, result: "rescheduled" };
}

/**
 * Runs a send. `bad_response` means Unipile got the request and most likely sent it, and a
 * LinkedIn `timeout` may have gone through: both count as sent (no duplicate invite/message).
 * An e-mail timeout is rethrown: the Idempotency-Key makes the retry safe.
 */
async function send(
  c: StepContext,
  interaction: InteractionKind,
  subject: string | null,
  fn: () => Promise<Partial<SentInfo>>,
): Promise<ActionOutcome> {
  try {
    const info = await fn();
    return { kind: "sent", interaction, info: { ...NO_INFO, ...info, subject } };
  } catch (err) {
    const limited = rateLimited(err, c);
    if (limited) return limited;
    if (err instanceof UnipileError) {
      const unknownOutcome = err.code === "bad_response" || (err.code === "timeout" && c.step.channel !== "email");
      if (unknownOutcome) {
        logger.warn("Unipile send outcome unknown; treated as sent", {
          enrollmentId: c.enrollmentId,
          stepIndex: c.stepIndex,
          code: err.code,
        });
        return { kind: "sent", interaction, info: { ...NO_INFO, subject } };
      }
    }
    throw err;
  }
}

/**
 * Views the LinkedIn profile (one profile_view). Stores the provider id on the contact and the
 * relationship on the enrollment, so later runs reuse them instead of viewing the profile again.
 */
async function viewProfile(
  c: StepContext,
): Promise<{ providerId: string; isRelationship: boolean } | ActionOutcome> {
  const denied = await reserve(c, "profile_view");
  if (denied) return denied;
  let p: { providerId: string; isRelationship: boolean };
  try {
    p = await c.unipile.getUserProfile(c.account.accountId, c.contact.linkedinProviderId || c.contact.linkedinSlug!.trim());
  } catch (err) {
    const limited = rateLimited(err, c);
    if (limited) return limited;
    throw err;
  }
  if (!p.providerId) return skip(SKIP.profileNotFound);
  if (p.providerId !== c.contact.linkedinProviderId) {
    await db.doc(`contacts/${c.contactId}`).update({ linkedinProviderId: p.providerId });
    c.contact.linkedinProviderId = p.providerId;
  }
  await db.doc(`enrollments/${c.enrollmentId}`).update({ linkedinRelationship: p.isRelationship });
  c.relationship = p.isRelationship;
  c.viewed = true;
  return p;
}

/** Provider id and relationship: cached ones when this enrollment already viewed the profile. */
async function knownProfile(
  c: StepContext,
): Promise<{ providerId: string; isRelationship: boolean } | ActionOutcome> {
  if (c.contact.linkedinProviderId && c.relationship !== undefined) {
    return { providerId: c.contact.linkedinProviderId, isRelationship: c.relationship };
  }
  return viewProfile(c);
}

async function email(c: StepContext): Promise<ActionOutcome> {
  const to = c.contact.email?.trim();
  if (!to) return skip(SKIP.noEmail);
  let subject = renderTemplate(c.step.subject ?? "", c.vars);
  let replyTo: string | undefined;
  if (c.step.threadWithPrevious) {
    const prev = await previousEmail(c.enrollmentId, c.stepIndex);
    if (prev) {
      const prevSubject = prev.subject ?? "";
      subject = /^re:/i.test(prevSubject) ? prevSubject : `Re: ${prevSubject}`;
      replyTo = prev.providerMessageId ?? undefined;
      if (!replyTo) {
        logger.warn("threadWithPrevious: previous e-mail has no provider id; sent without reply_to", {
          enrollmentId: c.enrollmentId,
          stepIndex: c.stepIndex,
        });
      }
    }
  }
  const denied = await reserve(c, "email");
  if (denied) return denied;
  const label = `${c.enrollmentId}:${c.stepIndex}`;
  return send(c, "email_sent", subject, async () => {
    const r = await c.unipile.sendEmail({
      accountId: c.account.accountId,
      to: { identifier: to, displayName: `${c.contact.firstName ?? ""} ${c.contact.lastName ?? ""}`.trim() },
      subject,
      bodyHtml: textToHtml(renderTemplate(c.step.body, c.vars)),
      ...(replyTo ? { replyTo } : {}),
      trackingLabel: label,
      idempotencyKey: label,
    });
    return { providerMessageId: r.providerMessageId, trackingId: r.trackingId };
  });
}

async function previousEmail(enrollmentId: string, stepIndex: number): Promise<SentMessage | null> {
  const snap = await db
    .collection("sentMessages")
    .where("enrollmentId", "==", enrollmentId)
    .where("channel", "==", "email")
    .get();
  const prior = snap.docs.map((d) => d.data() as SentMessage).filter((m) => m.stepIndex < stepIndex);
  prior.sort((a, b) => b.stepIndex - a.stepIndex);
  return prior[0] ?? null;
}

async function invite(c: StepContext): Promise<ActionOutcome> {
  if (!hasLinkedin(c.contact)) return skip(SKIP.noLinkedin);
  const pre = await check(c, "invite");
  if (pre) return pre;
  const p = await knownProfile(c);
  if ("kind" in p) return p;
  if (p.isRelationship) return skip(SKIP.alreadyConnected);
  const denied = await reserve(c, "invite");
  if (denied) return denied;
  return send(c, "invite_sent", null, async () => {
    await c.unipile.sendInvitation(c.account.accountId, p.providerId);
    return {};
  });
}

async function inviteSentAt(enrollmentId: string): Promise<Date | null> {
  const snap = await db
    .collection("sentMessages")
    .where("enrollmentId", "==", enrollmentId)
    .where("channel", "==", "linkedin_invite")
    .get();
  const times = snap.docs.map((d) => (d.data() as SentMessage).sentAt.toDate().getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

async function message(c: StepContext): Promise<ActionOutcome> {
  if (!hasLinkedin(c.contact)) return skip(SKIP.noLinkedin);
  const pre = await check(c, "message");
  if (pre) return pre;
  const accepted = await db
    .collection("interactions")
    .where("contactId", "==", c.contactId)
    .where("kind", "==", "invite_accepted")
    .limit(1)
    .get();
  let related = !accepted.empty || c.relationship === true;
  let providerId = c.contact.linkedinProviderId;
  if (!providerId || (!related && c.relationship === undefined)) {
    const p = await viewProfile(c);
    if ("kind" in p) return p;
    providerId = p.providerId;
    related = related || p.isRelationship;
  }
  if (!related) {
    // While waiting, acceptance arrives as invite_accepted (webhook): no profile view per cycle.
    const invitedAt = await inviteSentAt(c.enrollmentId);
    if (invitedAt && c.now < addBusinessDays(invitedAt, c.settings.connectionWaitBusinessDays, c.settings)) {
      return { kind: "retry", at: addBusinessDays(c.now, 1, c.settings), result: "waiting" };
    }
    if (!c.viewed) {
      // One last look before giving up, in case the acceptance webhook was missed.
      const p = await viewProfile(c);
      if ("kind" in p) return p;
      providerId = p.providerId;
      related = p.isRelationship;
    }
    if (!related) return skip(SKIP.noConnection);
  }
  const denied = await reserve(c, "message");
  if (denied) return denied;
  const text = renderTemplate(c.step.body, c.vars);
  return send(c, "linkedin_message_sent", null, async () => {
    const r = await c.unipile.startChat(c.account.accountId, providerId!, text);
    return { chatId: r.chatId };
  });
}

async function comment(c: StepContext): Promise<ActionOutcome> {
  if (!hasLinkedin(c.contact)) return skip(SKIP.noLinkedin);
  const pre = await check(c, "comment");
  if (pre) return pre;
  let providerId = c.contact.linkedinProviderId;
  if (!providerId) {
    const p = await viewProfile(c);
    if ("kind" in p) return p;
    providerId = p.providerId;
  }
  let posts: Array<{ socialId: string; date: string }>;
  try {
    posts = await c.unipile.listUserPosts(c.account.accountId, providerId, 5);
  } catch (err) {
    const limited = rateLimited(err, c);
    if (limited) return limited;
    throw err;
  }
  const since = c.now.getTime() - RECENT_POST_MS;
  const recent = posts
    .map((p) => ({ ...p, t: Date.parse(p.date) }))
    .filter((p) => p.socialId && Number.isFinite(p.t) && p.t >= since)
    .sort((a, b) => b.t - a.t)[0];
  if (!recent) return skip(SKIP.noRecentPost);
  const denied = await reserve(c, "comment");
  if (denied) return denied;
  const text = renderTemplate(c.step.body, c.vars);
  return send(c, "comment_posted", null, async () => {
    await c.unipile.commentPost(c.account.accountId, recent.socialId, text);
    return {};
  });
}

/** Executes a send step (email or LinkedIn). call/task steps never get here. */
export async function runStepAction(c: StepContext): Promise<ActionOutcome> {
  switch (c.step.channel) {
    case "email":
      return email(c);
    case "linkedin_invite":
      return invite(c);
    case "linkedin_message":
      return message(c);
    case "linkedin_comment":
      return comment(c);
    default:
      throw new Error(`runStepAction: canal manual ${c.step.channel}`);
  }
}
