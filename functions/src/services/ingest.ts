import { FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  dncKeys,
  isBrazilLocation,
  linkedinSlug,
  normalizeDomain,
  type Company,
  type Contact,
  type RotationState,
  type UserDoc,
} from "@crm/shared";
import { resolveOwner } from "../domain/ownership";
import { pickNextSdr } from "../domain/rotation";
import type { ApolloClient, ApolloPersonFull, ApolloPersonHit } from "../integrations/apollo";
import { logger } from "firebase-functions/v2";
import { setCompanyOwner } from "./companyOwner";
import { canAffordEmailAndPhone, reserveCredits } from "./creditLedger";
import { db, getSettings } from "./firestore";
import { onQualifiedEngagement, type PhoneDeps } from "./phone";

export type IngestOutcome =
  | "created"
  | "duplicate"
  | "dnc"
  | "not_brazil"
  | "no_channel"
  | "budget_exhausted"
  | "phone_budget_full"
  | "no_owner_available";

export interface IngestContext {
  source: "apollo_auto" | "domain_list";
  uploaderEmail?: string;
  apollo: ApolloClient;
  now: Date;
  /** When set, a contact without e-mail gets its phone requested right after creation. */
  phone?: PhoneDeps;
}

/**
 * Only hits with an e-mail, or with no e-mail but a definite direct phone (LinkedIn-only leads, which
 * need the phone as their other channel), are worth a match credit.
 */
export function isIngestCandidate(hit: Pick<ApolloPersonHit, "hasEmail" | "hasDirectPhone">): boolean {
  return hit.hasEmail || hit.hasDirectPhone;
}

export interface IngestResult {
  outcome: IngestOutcome;
  contactId?: string;
  ownerEmail?: string;
  previousOwnerEmail?: string;
}

async function exists(field: "apolloPersonId" | "email" | "linkedinSlug", value: string): Promise<boolean> {
  const q = await db.collection("contacts").where(field, "==", value).limit(1).get();
  return !q.empty;
}

/** apolloSeen/{apolloId}: every Apollo id already paid for, so it is never matched again. */
const seenRef = (apolloId: string) => db.doc(`apolloSeen/${apolloId}`);

async function markSeen(ids: string[], outcome: IngestOutcome, now: Date): Promise<void> {
  const batch = db.batch();
  for (const id of ids) batch.set(seenRef(id), { outcome, at: Timestamp.fromDate(now) });
  await batch.commit();
}

/**
 * companies/{key}: normalized domain; else the company already linked to the Apollo org id;
 * else `apollo-org-<id>`; else a one-person bucket.
 */
async function companyKey(p: ApolloPersonFull, hit: ApolloPersonHit, personId: string): Promise<string> {
  const rawDomain = p.organizationDomain ?? hit.organizationDomain;
  const domain = rawDomain ? normalizeDomain(rawDomain) : null;
  if (domain) return domain;
  const orgId = p.apolloOrgId ?? hit.apolloOrgId;
  if (orgId) {
    const q = await db.collection("companies").where("apolloOrgId", "==", orgId).limit(1).get();
    return q.empty ? `apollo-org-${orgId}` : q.docs[0]!.id;
  }
  return `apollo-person-${personId}`;
}

/**
 * ingestPerson commits the new contact before handing the company's older contacts to the new
 * owner. If that handover was interrupted, the contact is owned by someone the company is not
 * (non-disqualified contacts always follow the company owner). Re-run the handover.
 */
async function finishHandover(contactRef: FirebaseFirestore.DocumentReference, now: Date): Promise<void> {
  const c = (await contactRef.get()).data();
  if (!c || !c.ownerEmail || c.status === "desqualificado" || !c.companyDomain) return;
  const company = (await db.doc(`companies/${c.companyDomain}`).get()).data();
  if (company && company.ownerEmail !== c.ownerEmail) {
    await setCompanyOwner(c.companyDomain, c.ownerEmail, now, "ingest");
  }
}

/** Asks Apollo for the phone of a contact created without e-mail; a failure never fails the ingest. */
async function requestPhoneForEmailless(contactId: string, now: Date, phone: PhoneDeps): Promise<void> {
  try {
    await onQualifiedEngagement(contactId, "linkedin_only_ingest", now, phone);
  } catch (e) {
    logger.error("linkedin-only phone request failed", { contactId, error: (e as Error).message });
  }
}

/** Retried ingest of an e-mail-less contact whose phone request never happened: ask now (idempotent via the claim). */
async function retryLostPhoneRequest(contactRef: FirebaseFirestore.DocumentReference, now: Date, phone?: PhoneDeps) {
  if (!phone) return;
  const c = (await contactRef.get()).data();
  if (c && c.email == null && c.phone == null && c.phoneRequestedAt == null) {
    await requestPhoneForEmailless(contactRef.id, now, phone);
  }
}

export async function ingestPerson(hit: ApolloPersonHit, ctx: IngestContext): Promise<IngestResult> {
  const { source, apollo, now } = ctx;
  const uploaderEmail = ctx.uploaderEmail?.trim().toLowerCase();
  const contactRef = db.doc(`contacts/apollo-${hit.id}`);
  if (!isIngestCandidate(hit)) return { outcome: "no_channel" };

  // 1. Already paid for (ingested or rejected): no credit spent. A retry of a hit whose
  //    owner handover was interrupted finishes that handover first.
  if ((await seenRef(hit.id).get()).exists) {
    await finishHandover(contactRef, now);
    await retryLostPhoneRequest(contactRef, now, ctx.phone);
    return { outcome: "duplicate" };
  }
  if ((await contactRef.get()).exists || (await exists("apolloPersonId", hit.id))) {
    await finishHandover(contactRef, now);
    await retryLostPhoneRequest(contactRef, now, ctx.phone);
    return { outcome: "duplicate" };
  }

  // 2a. A lead without e-mail is only worth a match if its phone can be paid too: otherwise skip
  //     it with nothing spent (a later search finds it again).
  if (!hit.hasEmail && !(await canAffordEmailAndPhone(now))) return { outcome: "phone_budget_full" };

  // 2. Reserve the email credit (errors such as ABORTED propagate for the caller to retry).
  const { allowed } = await reserveCredits("email", now);
  if (!allowed) return { outcome: "budget_exhausted" };

  // 3. Reveal the person; the credit stays spent whatever comes next, so every rejection
  //    from here on is remembered in apolloSeen.
  const p = await apollo.matchPerson(hit.id);
  const personId = p?.id || hit.id;
  const apolloIds = [...new Set([hit.id, personId])];
  const reject = async (outcome: IngestOutcome, ids = apolloIds): Promise<IngestResult> => {
    await markSeen(ids, outcome, now);
    return { outcome };
  };
  if (!p) return reject("no_channel");
  if (!isBrazilLocation(p.country)) return reject("not_brazil");

  const email = p.email?.trim().toLowerCase() || null;
  const slug = linkedinSlug(p.linkedinUrl);

  // 4. Best-effort duplicate check by match id and channel.
  if (personId !== hit.id) {
    // Keep the original outcome recorded for the match id; only remember the new hit id.
    if ((await seenRef(personId).get()).exists) return reject("duplicate", [hit.id]);
    const q = await db.collection("contacts").where("apolloPersonIds", "array-contains", personId).limit(1).get();
    if (!q.empty) return reject("duplicate");
  }
  if (email && (await exists("email", email))) return reject("duplicate");
  if (slug && (await exists("linkedinSlug", slug))) return reject("duplicate");

  // 5. Do-not-contact list.
  const keys = dncKeys({ email, linkedinSlug: slug });
  if (keys.length > 0) {
    const snaps = await db.getAll(...keys.map((k) => db.doc(`doNotContact/${k}`)));
    if (snaps.some((s) => s.exists)) return reject("dnc");
  }

  // 6. Nothing to reach the person through. Without e-mail, LinkedIn alone is not enough: the
  //    search must have signalled a direct phone (product owner rule).
  if (!email && !slug) return reject("no_channel");
  if (!email && !hit.hasDirectPhone) return reject("no_channel");

  // 7. Company ownership + contact creation, atomically.
  const settings = await getSettings();
  const key = await companyKey(p, hit, personId);
  const companyRef = db.doc(`companies/${key}`);
  const rotationRef = db.doc("system/rotation");

  let handoverTo: string | null = null;
  const result = await db.runTransaction(
    async (tx): Promise<IngestResult> => {
      handoverTo = null; // the callback may run again on contention
      // --- reads ---
      // Deterministic contact id: a concurrent ingest of the same hit conflicts here.
      if ((await tx.get(contactRef)).exists) return { outcome: "duplicate" };
      const companySnap = await tx.get(companyRef);
      const company = companySnap.exists ? (companySnap.data() as Company) : null;

      let owner: UserDoc | null = null;
      if (company?.ownerEmail) {
        const ownerSnap = await tx.get(db.doc(`users/${company.ownerEmail}`));
        owner = ownerSnap.exists ? (ownerSnap.data() as UserDoc) : null;
      }

      const resolution = resolveOwner({ company, owner, source, uploaderEmail, now, settings });

      let ownerEmail: string;
      let ownerExists: boolean;
      let nextRotation: RotationState | null = null;
      if (resolution.kind === "keep") {
        ownerEmail = resolution.email;
        ownerExists = true;
      } else if (resolution.kind === "assign") {
        ownerEmail = resolution.email;
        ownerExists = (await tx.get(db.doc(`users/${ownerEmail}`))).exists;
      } else {
        const usersSnap = await tx.get(db.collection("users"));
        const rotationSnap = await tx.get(rotationRef);
        const users = usersSnap.docs.map((d) => d.data() as UserDoc);
        const state: RotationState = rotationSnap.exists
          ? (rotationSnap.data() as RotationState)
          : { current: {} };
        const pick = pickNextSdr(users, state, settings);
        if (!pick) return { outcome: "no_owner_available" };
        ownerEmail = pick.email;
        ownerExists = true;
        nextRotation = pick.next;
      }

      // --- writes ---
      const ownerChanged = resolution.kind !== "keep";
      if (!company) {
        tx.create(companyRef, {
          domain: key,
          name: p.organizationName || hit.organizationName,
          nameLower: (p.organizationName || hit.organizationName).toLowerCase(),
          apolloOrgId: p.apolloOrgId ?? hit.apolloOrgId ?? null,
          hubspotId: null,
          ownerEmail,
          ownershipAnchorAt: Timestamp.fromDate(now),
          activeCadenceCount: 0,
          openDealCount: 0,
          allContactsDisqualified: false,
          source,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      // An existing company that changes owner goes through setCompanyOwner after the commit
      // (it moves all the company's contacts, which can exceed a transaction's write limit).
      const handOver = ownerChanged && company !== null;

      if (nextRotation) tx.set(rotationRef, nextRotation);

      if (ownerExists) {
        tx.update(db.doc(`users/${ownerEmail}`), { activeLeadCount: FieldValue.increment(1) });
      }

      const contact: Omit<Contact, "createdAt"> & { createdAt: FieldValue } = {
        companyDomain: key,
        firstName: p.firstName,
        lastName: p.lastName,
        title: p.title,
        email,
        emailStatus: p.emailStatus,
        linkedinSlug: slug,
        country: p.country,
        apolloPersonId: hit.id,
        apolloPersonIds: apolloIds,
        hubspotId: null,
        ownerEmail,
        status: "novo",
        cadenceBlocked: null,
        source,
        notes: "",
        linkedinProviderId: null,
        activeEnrollmentId: null,
        phone: null,
        phoneRequestedAt: null,
        createdAt: FieldValue.serverTimestamp(),
      };
      tx.create(contactRef, contact);
      for (const id of apolloIds) tx.set(seenRef(id), { outcome: "created", at: Timestamp.fromDate(now) });

      const result: IngestResult = { outcome: "created", contactId: contactRef.id, ownerEmail };
      if (handOver) handoverTo = ownerEmail;
      if (source === "domain_list" && company?.ownerEmail && company.ownerEmail !== uploaderEmail) {
        result.previousOwnerEmail = company.ownerEmail;
      }
      return result;
    },
    { maxAttempts: 20 },
  );
  // handOver also counts the new contact (created with the new owner) in the owner's counter.
  if (handoverTo) await setCompanyOwner(key, handoverTo, now, "ingest");
  if (result.outcome === "created" && !email && ctx.phone) {
    await requestPhoneForEmailless(contactRef.id, now, ctx.phone);
  }
  return result;
}
