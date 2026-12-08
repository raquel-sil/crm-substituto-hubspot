import { Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import type { CadenceVersion, Contact, Enrollment, SentMessage } from "@crm/shared";
import { isLikelyBotClick } from "../domain/clickFilter";
import { emailNumber } from "../domain/interactionText";
import { db, getSettings } from "./firestore";
import { recordInteraction } from "./interactions";
import type { InboundDeps } from "./inbound";

export type TrackingDeps = Pick<InboundDeps, "onQualifiedEngagement" | "phone">;

/** Fields of the email_tracking webhooks (mail_opened / mail_link_clicked). */
export type TrackingEvent = {
  /** Webhook dedupe key: every id written below derives from it, so a redelivery adds nothing. */
  key: string;
  label?: string;
  trackingId?: string;
  url?: string;
  date?: string;
};

type Sent = { id: string; m: SentMessage };

/** `label` is `${enrollmentId}:${stepIndex}` (set by Task 9 on send); sentMessages id is `${enrollmentId}_${stepIndex}`. */
async function findSent(e: TrackingEvent): Promise<Sent | null> {
  const label = e.label ?? "";
  const cut = label.lastIndexOf(":");
  if (cut > 0 && /^\d+$/.test(label.slice(cut + 1))) {
    const id = `${label.slice(0, cut)}_${label.slice(cut + 1)}`;
    const snap = await db.doc(`sentMessages/${id}`).get();
    if (snap.exists) return { id, m: snap.data() as SentMessage };
  }
  if (e.trackingId) {
    const q = await db.collection("sentMessages").where("trackingId", "==", e.trackingId).limit(1).get();
    if (!q.empty) return { id: q.docs[0].id, m: q.docs[0].data() as SentMessage };
  }
  return null;
}

async function context(s: Sent) {
  const [enr, contact] = await Promise.all([
    db.doc(`enrollments/${s.m.enrollmentId}`).get(),
    db.doc(`contacts/${s.m.contactId}`).get(),
  ]);
  const e = enr.data() as Enrollment | undefined;
  const c = contact.data() as Contact | undefined;
  if (!e || !c) return null;
  const v = await db.doc(`cadences/${e.cadenceId}/versions/${e.version}`).get();
  const steps = (v.data() as CadenceVersion | undefined)?.steps ?? [];
  return {
    cadenceName: e.cadenceName,
    emailNumber: emailNumber(steps, s.m.stepIndex),
    base: {
      contactId: s.m.contactId,
      companyDomain: c.companyDomain,
      ownerEmail: s.m.ownerEmail,
      enrollmentId: s.m.enrollmentId,
      channel: "email" as const,
    },
  };
}

/** Link label: last path segment without extension, or the domain when there is no path. */
export function linkLabel(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const seg = u.pathname.split("/").filter(Boolean).pop();
  if (!seg) return u.hostname;
  let name = seg;
  try {
    name = decodeURIComponent(seg);
  } catch {
    // keep the raw segment
  }
  return name.replace(/\.[A-Za-z0-9]{1,5}$/, "") || u.hostname;
}

/** mail_opened: weak signal (pixel opens are unreliable: Apple MPP, scanners). */
export async function onEmailOpened(e: TrackingEvent, now: Date): Promise<void> {
  const sent = await findSent(e);
  const ctx = sent && (await context(sent));
  if (!ctx) return logger.info("mail_opened for unknown e-mail ignored", { label: e.label });
  const at = Date.parse(e.date ?? "");
  await recordInteraction({
    ...ctx.base,
    id: `email_opened_${e.key}`,
    at: Number.isFinite(at) ? new Date(at) : now,
    kind: "email_opened",
    weak: true,
    details: { cadenceName: ctx.cadenceName, emailNumber: ctx.emailNumber },
  });
}

const RECENT_CLICKS_KEPT = 20;
type StoredClick = { url: string; at: Timestamp };

/**
 * mail_link_clicked: records the click (flagged when it looks like a scanner) and, when it does not,
 * asks for the phone. The burst check and the click write run in one transaction on the sentMessages
 * doc (which keeps the recent clicks), so parallel scanner clicks see each other. Redelivery is
 * safe: the click doc and the interaction have ids derived from the webhook key, and a phone
 * request error is rethrown (500, Unipile redelivers); onQualifiedEngagement is itself idempotent.
 */
export async function onLinkClicked(e: TrackingEvent, deps: TrackingDeps, now: Date): Promise<void> {
  const sent = await findSent(e);
  const ctx = sent && (await context(sent));
  if (!sent || !ctx || !e.url) return logger.info("mail_link_clicked for unknown e-mail ignored", { label: e.label });
  const url = e.url;
  const parsed = Date.parse(e.date ?? "");
  const clickAt = Number.isFinite(parsed) ? new Date(parsed) : now;
  const settings = await getSettings();
  const sentRef = db.doc(`sentMessages/${sent.id}`);
  const clickRef = sentRef.collection("clicks").doc(e.key);
  const suspectedBot = await db.runTransaction(async (tx) => {
    const [sentSnap, clickSnap] = await Promise.all([tx.get(sentRef), tx.get(clickRef)]);
    if (clickSnap.exists) return (clickSnap.data() as { suspectedBot: boolean }).suspectedBot;
    const m = sentSnap.data() as SentMessage & { recentClicks?: StoredClick[] };
    const recent = (m.recentClicks ?? []).map((c) => ({ url: c.url, at: c.at.toDate() }));
    const bot = isLikelyBotClick({ clickAt, sentAt: m.sentAt.toDate(), recentClicks: recent, url }, settings);
    tx.create(clickRef, { url, at: Timestamp.fromDate(clickAt), suspectedBot: bot });
    tx.update(sentRef, {
      recentClicks: [...(m.recentClicks ?? []), { url, at: Timestamp.fromDate(clickAt) }].slice(-RECENT_CLICKS_KEPT),
    });
    return bot;
  });
  await recordInteraction({
    ...ctx.base,
    id: `link_clicked_${e.key}`,
    at: clickAt,
    kind: "link_clicked",
    suspectedBot,
    details: { cadenceName: ctx.cadenceName, emailNumber: ctx.emailNumber, link: linkLabel(url) },
  });
  if (!suspectedBot) await deps.onQualifiedEngagement(sent.m.contactId, "link_click", now, deps.phone);
}

/** new_relation: the lead accepted our invite. Matches the contact among the account owner's contacts. */
export async function onInvitationAccepted(
  e: { key: string; accountId: string; providerId?: string; publicIdentifier?: string },
  deps: TrackingDeps,
  now: Date,
): Promise<void> {
  const acc = (await db.doc(`unipileAccounts/${e.accountId}`).get()).data() as { ownerEmail?: string } | undefined;
  if (!acc?.ownerEmail) return logger.info("new_relation from unknown account ignored", { accountId: e.accountId });
  const mine = () => db.collection("contacts").where("ownerEmail", "==", acc.ownerEmail);
  let hit: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  if (e.providerId) hit = (await mine().where("linkedinProviderId", "==", e.providerId).limit(1).get()).docs[0];
  if (!hit && e.publicIdentifier) {
    hit = (await mine().where("linkedinSlug", "==", e.publicIdentifier).limit(1).get()).docs[0];
  }
  if (!hit) return logger.info("new_relation matched no contact", { accountId: e.accountId });
  const c = hit.data() as Contact;
  if (e.providerId && c.linkedinProviderId !== e.providerId) await hit.ref.update({ linkedinProviderId: e.providerId });
  // Same kind and contactId that cadenceStep's linkedin_message step queries to detect acceptance.
  await recordInteraction({
    id: `invite_accepted_${e.key}`,
    at: now,
    kind: "invite_accepted",
    channel: "linkedin",
    contactId: hit.id,
    companyDomain: c.companyDomain,
    ownerEmail: acc.ownerEmail,
    enrollmentId: c.activeEnrollmentId ?? null,
    details: {},
  });
  await deps.onQualifiedEngagement(hit.id, "invite_accepted", now, deps.phone);
}
