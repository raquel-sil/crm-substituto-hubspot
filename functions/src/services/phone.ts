import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import type { Contact } from "@crm/shared";
import { monthKey } from "../domain/credits";
import { functionUrl, secretsMatch } from "../http/urls";
import { db, getSettings } from "./firestore";
import { reserveCredits } from "./creditLedger";
import { recordInteraction } from "./interactions";

export type EngagementReason = "link_click" | "invite_accepted" | "reply" | "linkedin_only_ingest";

export interface PhoneDeps {
  apollo: {
    requestPhone(
      person: { apolloPersonId?: string; email?: string },
      webhookUrl: string,
    ): Promise<{ personId?: string } | void>;
  };
  /** APOLLO_WEBHOOK_TOKEN value. */
  token: string;
  /** Overridable for tests; defaults to the public URL of apolloPhoneWebhook. */
  webhookBaseUrl?: string;
}

/**
 * Called when a contact engages (link click, invite accepted, reply). Requests the phone from Apollo
 * once per contact: the claim on `phoneRequestedAt` is transactional, so concurrent or repeated
 * engagements spend at most one phone credit.
 */
export async function onQualifiedEngagement(
  contactId: string,
  reason: EngagementReason,
  now: Date,
  deps: PhoneDeps,
): Promise<void> {
  const ref = db.doc(`contacts/${contactId}`);
  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const c = snap.data() as Contact;
    if (c.phoneRequestedAt != null || c.phone != null) return null;
    const apolloPersonId = c.apolloPersonId ?? c.apolloPersonIds?.[0];
    if (!apolloPersonId && !c.email) return null; // nothing to ask Apollo with
    tx.update(ref, { phoneRequestedAt: Timestamp.fromDate(now) });
    return { apolloPersonId: apolloPersonId ?? undefined, email: c.email ?? undefined };
  });
  if (!claimed) return;

  // Clears the claim so a later engagement retries, and keeps the error on the contact.
  const clearClaim = async (e: unknown) => {
    const message = ((e as Error)?.message ?? String(e)).slice(0, 200);
    await ref.update({
      phoneRequestedAt: null,
      phoneRequestError: message,
      phoneRequestErrorAt: Timestamp.fromDate(now),
    });
    return message;
  };

  // Any throw after the claim (credit ledger contention, cap notification) must not leave
  // phoneRequestedAt set forever: the claim is cleared, the error stored, and the error rethrown.
  try {
    const { allowed } = await reserveCredits("phone", now);
    if (!allowed) {
      logger.warn("phone request denied: monthly credit cap reached", { contactId, reason });
      await notifyPhoneCapReached(now);
      await ref.update({ phoneRequestedAt: null }); // a later engagement (e.g. after the monthly reset) retries
      return;
    }

    const url = `${deps.webhookBaseUrl ?? functionUrl("apolloPhoneWebhook")}?token=${encodeURIComponent(deps.token)}`;
    try {
      const r = await deps.apollo.requestPhone(claimed, url);
      // Email-only contacts: remember Apollo's id so the webhook can match it.
      if (r && r.personId) await ref.update({ apolloPersonIds: FieldValue.arrayUnion(r.personId) });
    } catch (e) {
      // Never log the URL (it carries the token). Not rethrown: the reply is still handled.
      const message = await clearClaim(e);
      logger.error("apollo requestPhone failed", { contactId, reason, error: message });
    }
  } catch (e) {
    try {
      await clearClaim(e);
    } catch (clearErr) {
      logger.error("phone claim clear failed", { contactId, error: (clearErr as Error).message });
    }
    throw e;
  }
}

/** One credit_100 notification per master per month (deterministic ids make retries idempotent). */
async function notifyPhoneCapReached(now: Date): Promise<void> {
  const s = await getSettings();
  const month = monthKey(now, s.timezone);
  for (const to of s.masterEmails) {
    try {
      await db.doc(`notifications/credit_100_phone_${month}_${to}`).create({
        to,
        kind: "credit_100",
        message: `Créditos Apollo de ${month}: teto atingido, telefone não solicitado.`,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      if ((e as { code?: number }).code !== 6) throw e; // 6 = ALREADY_EXISTS
    }
  }
}

interface PhoneWebhookBody {
  people?: Array<{
    id?: string;
    email?: string | null;
    phone_numbers?: Array<{ sanitized_number?: string | null; type_cd?: string | null }>;
  }>;
}

/** Picks the first sanitized number, preferring mobile. */
export function pickPhone(numbers: NonNullable<PhoneWebhookBody["people"]>[number]["phone_numbers"]): string | null {
  const valid = (numbers ?? []).filter((n) => typeof n.sanitized_number === "string" && n.sanitized_number);
  const best = valid.find((n) => n.type_cd === "mobile") ?? valid[0];
  return best?.sanitized_number ?? null;
}

/** Applies Apollo's phone webhook. Idempotent: a stored phone is never overwritten, one interaction per outcome. */
export async function processApolloPhoneWebhook(body: unknown, now: Date): Promise<void> {
  const people = (body as PhoneWebhookBody | null)?.people;
  if (!Array.isArray(people)) return;
  for (const p of people) {
    if (!p?.id) continue;
    let found = await db.collection("contacts").where("apolloPersonIds", "array-contains", p.id).limit(1).get();
    const email = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
    if (found.empty && email) {
      found = await db.collection("contacts").where("email", "==", email).limit(1).get();
    }
    if (found.empty) {
      logger.warn("apollo phone webhook for unknown person", { apolloPersonId: p.id });
      continue;
    }
    const ref = found.docs[0].ref;
    const phone = pickPhone(p.phone_numbers);
    const kind = phone ? "phone_found" : "phone_not_found";
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const c = snap.data() as Contact;
      if (c.phone != null) return;
      if (!phone) {
        const prior = await tx.get(
          db.collection("interactions").where("contactId", "==", ref.id).where("kind", "==", "phone_not_found").limit(1),
        );
        if (!prior.empty) return;
      }
      if (phone) tx.update(ref, { phone });
      await recordInteraction(
        { at: now, kind, channel: "phone", contactId: ref.id, companyDomain: c.companyDomain, ownerEmail: c.ownerEmail ?? "", enrollmentId: null, details: {} },
        tx,
      );
    });
  }
}

/** Token check + processing; the onRequest wrapper only maps `status` to the HTTP response. */
export async function handleApolloPhoneWebhook(
  req: { token: unknown; body: unknown },
  expectedToken: string,
  now: Date,
): Promise<{ status: 200 | 403 }> {
  if (!secretsMatch(req.token, expectedToken)) return { status: 403 };
  await processApolloPhoneWebhook(req.body, now);
  return { status: 200 };
}
