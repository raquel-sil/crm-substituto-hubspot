import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { countsAsActiveLead } from "../domain/ownership";
import { resumeEnrollment } from "./enrollment";
import { db } from "./firestore";

const CHUNK = 400; // Firestore batch limit is 500 writes
const IN_LIMIT = 30; // Firestore `in` filter limit

type WriteOp = (b: FirebaseFirestore.WriteBatch) => void;

async function commitChunks(ops: WriteOp[]): Promise<void> {
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + CHUNK)) op(batch);
    await batch.commit();
  }
}

/** Docs of `collection` whose contactId is one of `ids`, grouped by contact, filtered by `keep`. */
async function byContact(
  collection: string,
  ids: string[],
  keep: (d: FirebaseFirestore.DocumentData) => boolean,
): Promise<Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>> {
  const out = new Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>();
  for (let i = 0; i < ids.length; i += IN_LIMIT) {
    const snap = await db.collection(collection).where("contactId", "in", ids.slice(i, i + IN_LIMIT)).get();
    for (const d of snap.docs) {
      if (!keep(d.data())) continue;
      const list = out.get(d.data().contactId) ?? [];
      list.push(d);
      out.set(d.data().contactId, list);
    }
  }
  return out;
}

/**
 * The only path that changes a company's owner. Moves the company's non-disqualified contacts
 * (HubSpot imports included) to the new owner (null on release), moves the owner of their
 * active/paused enrollments (release pauses the active ones with pauseReason 'sem_dono'),
 * adjusts users.activeLeadCount and finally writes ownerEmail and ownershipAnchorAt. With a new
 * owner (not on release), the contacts' open SdrTasks and pending reply alerts (escalated ones
 * included) move too, and enrollments paused 'sem_dono' are resumed after the batches commit.
 *
 * Safe to retry after a partial failure: the company is written last, each batch holds whole
 * contacts together with their counter deltas, and deltas derive from each contact's current
 * owner, so contacts already moved add nothing. Tasks and alerts are rewritten only when their
 * owner differs, and a 'sem_dono' pause left by a failed run is found again and resumed.
 */
export async function setCompanyOwner(
  domain: string,
  newOwner: string | null,
  now: Date,
  reason: "reassign" | "release" | "ingest",
): Promise<void> {
  void reason;
  const companyRef = db.doc(`companies/${domain}`);
  const companySnap = await companyRef.get();
  const prevOwner = (companySnap.data()?.ownerEmail as string | null | undefined) || null;
  const anchor = Timestamp.fromDate(now);

  const contacts = await db.collection("contacts").where("companyDomain", "==", domain).get();
  const moved = contacts.docs.filter((c) => c.data().status !== "desqualificado");

  // Enrollments (untyped here): active/paused ones of the moved contacts follow the owner.
  const ids = moved.map((c) => c.id);
  const enrollments = await byContact("enrollments", ids, (e) => e.status === "active" || e.status === "paused");
  // Work waiting on a person follows a new owner; on release it stays with the previous one.
  const none = new Map<string, FirebaseFirestore.QueryDocumentSnapshot[]>();
  const tasks = newOwner ? await byContact("sdrTasks", ids, (t) => t.status === "open") : none;
  const alerts = newOwner ? await byContact("replyAlerts", ids, (a) => a.status === "pending") : none;
  const toResume: string[] = [];

  let ops: WriteOp[] = [];
  let deltas = new Map<string, number>();
  const flush = async () => {
    const entries = [...deltas].filter(([, n]) => n !== 0);
    if (entries.length) {
      // Skip owners without a users doc (an update on a missing doc fails the batch).
      const snaps = await db.getAll(...entries.map(([email]) => db.doc(`users/${email}`)));
      entries.forEach(([email, n], i) => {
        if (snaps[i]!.exists) {
          ops.push((b) => b.update(db.doc(`users/${email}`), { activeLeadCount: FieldValue.increment(n) }));
        }
      });
    }
    if (ops.length) await commitChunks(ops);
    ops = [];
    deltas = new Map();
  };

  for (const c of moved) {
    const d = c.data();
    const unit: WriteOp[] = [];
    const unitDeltas: Array<[string, number]> = [];
    if (d.ownerEmail !== newOwner) {
      unit.push((b) => b.update(c.ref, { ownerEmail: newOwner }));
      if (countsAsActiveLead(d)) {
        // Counted before only when the previous company owner also owned the contact.
        if (prevOwner && d.ownerEmail === prevOwner) unitDeltas.push([prevOwner, -1]);
        if (newOwner) unitDeltas.push([newOwner, 1]);
      }
    }
    for (const e of enrollments.get(c.id) ?? []) {
      if (newOwner === null && e.data().status === "active") {
        unit.push((b) =>
          b.update(e.ref, { ownerEmail: null, status: "paused", pauseReason: "sem_dono", updatedAt: anchor }),
        );
      } else if ((e.data().ownerEmail ?? null) !== newOwner) {
        unit.push((b) => b.update(e.ref, { ownerEmail: newOwner, updatedAt: anchor }));
      }
      if (newOwner && e.data().status === "paused" && e.data().pauseReason === "sem_dono") toResume.push(e.id);
    }
    for (const t of [...(tasks.get(c.id) ?? []), ...(alerts.get(c.id) ?? [])]) {
      if (t.data().ownerEmail !== newOwner) unit.push((b) => b.update(t.ref, { ownerEmail: newOwner }));
    }
    // Keep a contact's writes and its counter deltas in one batch (+2 for the counter docs).
    if (ops.length + unit.length + 2 > CHUNK) await flush();
    ops.push(...unit);
    for (const [email, n] of unitDeltas) deltas.set(email, (deltas.get(email) ?? 0) + n);
  }
  await flush();
  // After the owner is on every enrollment (resume requires it); before the company, so a failed
  // resume makes the caller retry the whole handover.
  for (const id of toResume) await resumeEnrollment(id, "sistema", now, "sem_dono");
  await companyRef.update({ ownerEmail: newOwner, ownershipAnchorAt: anchor, updatedAt: anchor });
}
