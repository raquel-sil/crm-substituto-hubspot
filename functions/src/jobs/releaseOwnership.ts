import { FieldPath } from "firebase-admin/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import type { Company } from "@crm/shared";
import { REGION } from "../config";
import { countsAsActiveLead, isOwnershipExpired } from "../domain/ownership";
import { setCompanyOwner } from "../services/companyOwner";
import { db, getSettings } from "../services/firestore";

const CHUNK = 400; // Firestore batch limit is 500 writes

/** Frees companies whose ownership expired; returns how many were released. */
export async function releaseExpiredOwnershipImpl(now: Date, pageSize = 200): Promise<number> {
  const settings = await getSettings();
  let released = 0;
  let last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = db.collection("companies").where("ownerEmail", "!=", null).orderBy("ownerEmail").limit(pageSize);
    if (last) q = q.startAfter(last);
    const page = await q.get();
    if (page.empty) break;
    for (const d of page.docs) {
      if (isOwnershipExpired(d.data() as Company, now, settings)) {
        await setCompanyOwner(d.id, null, now, "release");
        released++;
      }
    }
    last = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
  }
  await recountActiveLeads(pageSize);
  return released;
}

/** Pages through a query ordered by document id. */
async function forEachPage(
  base: FirebaseFirestore.Query,
  pageSize: number,
  fn: (docs: FirebaseFirestore.QueryDocumentSnapshot[]) => Promise<void> | void,
): Promise<void> {
  let last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = base.orderBy(FieldPath.documentId()).limit(pageSize);
    if (last) q = q.startAfter(last);
    const page = await q.get();
    if (page.empty) return;
    await fn(page.docs);
    if (page.size < pageSize) return;
    last = page.docs[page.docs.length - 1];
  }
}

/**
 * Rewrites users/{email}.activeLeadCount from the data: contacts the user owns that are not
 * disqualified, not from HubSpot, and belong to companies the user currently owns. Corrects
 * any drift of the incremental counters.
 */
export async function recountActiveLeads(pageSize = 500): Promise<void> {
  const ops: Array<[FirebaseFirestore.DocumentReference, number]> = [];
  await forEachPage(db.collection("users"), pageSize, async (users) => {
    for (const u of users) {
      const email = u.id;
      const owned = new Set<string>();
      await forEachPage(db.collection("companies").where("ownerEmail", "==", email).select(), pageSize, (docs) => {
        for (const d of docs) owned.add(d.id);
      });
      let count = 0;
      if (owned.size) {
        await forEachPage(
          db.collection("contacts").where("ownerEmail", "==", email).select("status", "source", "companyDomain"),
          pageSize,
          (docs) => {
            for (const d of docs) {
              const c = d.data();
              if (countsAsActiveLead(c) && owned.has(c.companyDomain)) count++;
            }
          },
        );
      }
      if (u.data().activeLeadCount !== count) ops.push([u.ref, count]);
    }
  });
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = db.batch();
    for (const [ref, n] of ops.slice(i, i + CHUNK)) batch.update(ref, { activeLeadCount: n });
    await batch.commit();
  }
}

export const releaseExpiredOwnership = onSchedule(
  { schedule: "30 3 * * *", timeZone: "America/Sao_Paulo", region: REGION, timeoutSeconds: 540 },
  async () => {
    await releaseExpiredOwnershipImpl(new Date());
  },
);
