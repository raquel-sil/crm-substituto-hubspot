import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import {
  dncKeys,
  type Cadence,
  type CadenceStep,
  type CadenceVersion,
  type Contact,
  type Enrollment,
  type EnrollmentEndReason,
  type EnrollmentPauseReason,
  type Role,
} from "@crm/shared";
import { requireUser } from "../auth/roles";
import { REGION } from "../config";
import { addBusinessDays, nextBusinessMoment } from "../domain/businessTime";
import { enqueueStep } from "../jobs/stepQueue";
import { db, getSettings } from "./firestore";
import { recordInteraction } from "./interactions";
import { sdrTaskRef } from "./sdrTasks";

type Actor = { email: string; role: Role };

export type EnrollRefusal =
  | "blocked"
  | "disqualified"
  | "dnc"
  | "no_owner"
  | "already_enrolled"
  | "no_channel_for_cadence"
  | "archived_cadence";

const bad = (msg: string) => new HttpsError("invalid-argument", msg);
const SEND_CHANNEL = {
  email: "email",
  linkedin_invite: "linkedin",
  linkedin_message: "linkedin",
  linkedin_comment: "linkedin",
} as const;

/** True when the cadence has send steps and none of them can reach the contact. */
function noChannel(steps: CadenceStep[], c: Pick<Contact, "email" | "linkedinSlug">): boolean {
  const send = steps.filter((s) => s.channel in SEND_CHANNEL);
  if (send.length === 0) return false;
  const has = { email: !!c.email?.trim(), linkedin: !!c.linkedinSlug?.trim() };
  return send.every((s) => !has[SEND_CHANNEL[s.channel as keyof typeof SEND_CHANNEL]]);
}

export async function enrollContact(
  contactId: string,
  cadenceId: string,
  actorEmail: string,
  now: Date,
): Promise<{ enrollmentId: string } | { refused: EnrollRefusal }> {
  const settings = await getSettings();
  const contactRef = db.doc(`contacts/${contactId}`);
  const cadenceRef = db.doc(`cadences/${cadenceId}`);
  const enrollmentRef = db.collection("enrollments").doc();

  const result = await db.runTransaction(async (tx) => {
    const [contactSnap, cadenceSnap] = await Promise.all([tx.get(contactRef), tx.get(cadenceRef)]);
    if (!contactSnap.exists) throw new HttpsError("not-found", "Contato não encontrado");
    if (!cadenceSnap.exists) throw new HttpsError("not-found", "Cadência não encontrada");
    const contact = contactSnap.data() as Contact;
    const cadence = cadenceSnap.data() as Cadence;
    if (cadence.status === "archived") return { refused: "archived_cadence" as const };
    if (contact.cadenceBlocked) return { refused: "blocked" as const };
    if (contact.status === "desqualificado") return { refused: "disqualified" as const };
    if (contact.activeEnrollmentId) return { refused: "already_enrolled" as const };
    if (!contact.ownerEmail) return { refused: "no_owner" as const };
    const keys = dncKeys({ email: contact.email, linkedinSlug: contact.linkedinSlug });
    const dnc = await Promise.all(keys.map((k) => tx.get(db.doc(`doNotContact/${k}`))));
    if (dnc.some((s) => s.exists)) return { refused: "dnc" as const };
    const versionSnap = await tx.get(cadenceRef.collection("versions").doc(String(cadence.currentVersion)));
    const steps = (versionSnap.data() as CadenceVersion | undefined)?.steps;
    if (!steps?.length) throw new HttpsError("failed-precondition", "Cadência sem passos");
    if (noChannel(steps, contact)) return { refused: "no_channel_for_cadence" as const };
    const companyRef = db.doc(`companies/${contact.companyDomain}`);
    const companySnap = await tx.get(companyRef);

    const nextRunAt = addBusinessDays(now, steps[0].delayBusinessDays, settings);
    const ts = Timestamp.fromDate(now);
    const enrollment: Enrollment = {
      contactId,
      companyDomain: contact.companyDomain,
      ownerEmail: contact.ownerEmail,
      cadenceId,
      cadenceName: cadence.name,
      version: cadence.currentVersion,
      stepIndex: 0,
      status: "active",
      pauseReason: null,
      resumeAt: null,
      oooResumes: 0,
      nextRunAt: Timestamp.fromDate(nextRunAt),
      endReason: null,
      enrolledBy: actorEmail,
      createdAt: ts,
      updatedAt: ts,
    };
    tx.create(enrollmentRef, enrollment);
    tx.update(contactRef, { activeEnrollmentId: enrollmentRef.id });
    if (companySnap.exists) tx.update(companyRef, { activeCadenceCount: FieldValue.increment(1) });
    return { enrollmentId: enrollmentRef.id, nextRunAt };
  });

  if ("refused" in result) return result;
  await enqueueStep(result.enrollmentId, 0, result.nextRunAt);
  return { enrollmentId: result.enrollmentId };
}

type Loaded = { ref: FirebaseFirestore.DocumentReference; e: Enrollment };

async function loadEnrollment(tx: FirebaseFirestore.Transaction, id: string): Promise<Loaded> {
  const ref = db.doc(`enrollments/${id}`);
  const snap = await tx.get(ref);
  if (!snap.exists) throw new HttpsError("not-found", "Inscrição não encontrada");
  return { ref, e: snap.data() as Enrollment };
}

const interactionOwner = (e: Enrollment, actorEmail: string) => e.ownerEmail ?? actorEmail;

export async function pauseEnrollment(
  id: string,
  reason: EnrollmentPauseReason,
  actorEmail: string,
  now: Date,
  resumeAt?: Timestamp | null,
  /** Counts an out-of-office pause in the same write (inbound replies). */
  countOooResume = false,
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const { ref, e } = await loadEnrollment(tx, id);
    if (e.status !== "active") return; // already paused or ended
    tx.update(ref, {
      ...(countOooResume ? { oooResumes: FieldValue.increment(1) } : {}),
      status: "paused",
      pauseReason: reason,
      resumeAt: resumeAt ?? null,
      nextRunAt: null,
      updatedAt: Timestamp.fromDate(now),
    });
    await recordInteraction(
      {
        at: now,
        kind: "cadence_paused",
        contactId: e.contactId,
        companyDomain: e.companyDomain,
        ownerEmail: interactionOwner(e, actorEmail),
        enrollmentId: id,
        details: { cadenceName: e.cadenceName },
      },
      tx,
    );
  });
}

/** Resumes a paused enrollment (only one paused for `onlyReason`, when given). */
export async function resumeEnrollment(
  id: string,
  actorEmail: string,
  now: Date,
  onlyReason?: EnrollmentPauseReason,
): Promise<void> {
  const settings = await getSettings();
  const at = nextBusinessMoment(now, settings);
  const stepIndex = await db.runTransaction(async (tx) => {
    const { ref, e } = await loadEnrollment(tx, id);
    if (e.status !== "paused" || (onlyReason && e.pauseReason !== onlyReason)) return null;
    if (!e.ownerEmail) throw new HttpsError("failed-precondition", "A empresa está sem dono");
    tx.update(ref, {
      status: "active",
      pauseReason: null,
      resumeAt: null,
      nextRunAt: Timestamp.fromDate(at),
      updatedAt: Timestamp.fromDate(now),
    });
    await recordInteraction(
      {
        at: now,
        kind: "cadence_resumed",
        contactId: e.contactId,
        companyDomain: e.companyDomain,
        ownerEmail: interactionOwner(e, actorEmail),
        enrollmentId: id,
        details: { cadenceName: e.cadenceName },
      },
      tx,
    );
    return e.stepIndex;
  });
  if (stepIndex !== null) await enqueueStep(id, stepIndex, at);
}

/**
 * Ends an active or paused enrollment; no-op when it already ended. Whatever the reason, an open
 * SdrTask of the current step is closed as 'cancelled' (no history), so it leaves Tarefas and the
 * overdue reminders.
 */
export async function stopEnrollment(
  id: string,
  endReason: EnrollmentEndReason,
  actorEmail: string,
  now: Date,
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const { ref, e } = await loadEnrollment(tx, id);
    if (e.status === "stopped" || e.status === "completed") return;
    const contactRef = db.doc(`contacts/${e.contactId}`);
    const companyRef = db.doc(`companies/${e.companyDomain}`);
    const taskRef = sdrTaskRef(id, e.stepIndex);
    const [contactSnap, companySnap, taskSnap] = await Promise.all([
      tx.get(contactRef),
      tx.get(companyRef),
      tx.get(taskRef),
    ]);
    const ts = Timestamp.fromDate(now);
    if (taskSnap.exists && taskSnap.data()!.status === "open") {
      tx.update(taskRef, { status: "cancelled", doneAt: ts });
    }
    tx.update(ref, {
      status: endReason === "concluida" ? "completed" : "stopped",
      endReason,
      stoppedNextRunAt: e.nextRunAt ?? null,
      nextRunAt: null,
      resumeAt: null,
      updatedAt: ts,
    });
    if (contactSnap.exists && contactSnap.data()!.activeEnrollmentId === id) {
      tx.update(contactRef, { activeEnrollmentId: null });
    }
    if (companySnap.exists) {
      // The 90-day ownership clock restarts when the last cadence ends (plan decision).
      // Clamped at 0: enrollment skips the increment when the company doc was missing.
      const count = (companySnap.data()!.activeCadenceCount as number | undefined) ?? 0;
      tx.update(companyRef, { activeCadenceCount: Math.max(0, count - 1), ownershipAnchorAt: ts });
    }
    await recordInteraction(
      {
        at: now,
        kind: "cadence_stopped",
        contactId: e.contactId,
        companyDomain: e.companyDomain,
        ownerEmail: interactionOwner(e, actorEmail),
        enrollmentId: id,
        details: { cadenceName: e.cadenceName },
      },
      tx,
    );
  });
}

function assertOwnerOrMaster(actor: Actor, ownerEmail: string | null | undefined): void {
  if (actor.role !== "master" && ownerEmail !== actor.email) {
    throw new HttpsError("permission-denied", "Só o dono do contato (ou o master) pode fazer isso");
  }
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v) throw bad(`${name} obrigatório`);
  return v;
};

export async function enrollContactImpl(
  actor: Actor,
  input: { contactId: unknown; cadenceId: unknown },
  now: Date = new Date(),
) {
  const contactId = str(input?.contactId, "contactId");
  const cadenceId = str(input?.cadenceId, "cadenceId");
  const snap = await db.doc(`contacts/${contactId}`).get();
  if (!snap.exists) throw new HttpsError("not-found", "Contato não encontrado");
  assertOwnerOrMaster(actor, snap.data()!.ownerEmail);
  return enrollContact(contactId, cadenceId, actor.email, now);
}

async function ownerOfEnrollment(actor: Actor, enrollmentId: string): Promise<void> {
  const snap = await db.doc(`enrollments/${enrollmentId}`).get();
  if (!snap.exists) throw new HttpsError("not-found", "Inscrição não encontrada");
  const e = snap.data() as Enrollment;
  let owner = e.ownerEmail;
  if (!owner) owner = ((await db.doc(`contacts/${e.contactId}`).get()).data()?.ownerEmail as string | null) ?? null;
  assertOwnerOrMaster(actor, owner);
}

export async function pauseEnrollmentImpl(
  actor: Actor,
  input: { enrollmentId: unknown; resumeAtMs?: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const id = str(input?.enrollmentId, "enrollmentId");
  await ownerOfEnrollment(actor, id);
  let resumeAt: Timestamp | null = null;
  if (input.resumeAtMs !== undefined && input.resumeAtMs !== null) {
    if (typeof input.resumeAtMs !== "number" || !Number.isFinite(input.resumeAtMs)) throw bad("resumeAtMs inválido");
    resumeAt = Timestamp.fromMillis(input.resumeAtMs);
  }
  await pauseEnrollment(id, "manual", actor.email, now, resumeAt);
  return { ok: true };
}

export async function resumeEnrollmentImpl(
  actor: Actor,
  input: { enrollmentId: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const id = str(input?.enrollmentId, "enrollmentId");
  await ownerOfEnrollment(actor, id);
  await resumeEnrollment(id, actor.email, now);
  return { ok: true };
}

export async function stopEnrollmentImpl(
  actor: Actor,
  input: { enrollmentId: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const id = str(input?.enrollmentId, "enrollmentId");
  await ownerOfEnrollment(actor, id);
  await stopEnrollment(id, "manual", actor.email, now);
  return { ok: true };
}

const opts = { region: REGION };

export const enrollContactCallable = onCall(opts, async (req) =>
  enrollContactImpl(await requireUser(req), req.data ?? {}),
);
export const pauseEnrollmentCallable = onCall(opts, async (req) =>
  pauseEnrollmentImpl(await requireUser(req), req.data ?? {}),
);
export const resumeEnrollmentCallable = onCall(opts, async (req) =>
  resumeEnrollmentImpl(await requireUser(req), req.data ?? {}),
);
export const stopEnrollmentCallable = onCall(opts, async (req) =>
  stopEnrollmentImpl(await requireUser(req), req.data ?? {}),
);
