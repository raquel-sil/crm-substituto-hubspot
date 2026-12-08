import { beforeUserCreated as onCreate, beforeUserSignedIn as onSignIn } from "firebase-functions/v2/identity";
import { FieldValue } from "firebase-admin/firestore";
import type { Role, Settings } from "@crm/shared";
import { REGION } from "../config";
import { db, getSettings } from "../services/firestore";
import { assertAllowedEmail, roleFor } from "./roles";

/** Creates or updates users/{email}, keeping existing fields. Returns the role. */
export async function upsertUserOnSignIn(
  email: string,
  uid: string,
  name: string,
  s: Settings,
): Promise<Role> {
  const id = email.toLowerCase();
  const ref = db.doc(`users/${id}`);
  const role = roleFor(id, s);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = snap.data() ?? {};
      const upd: Record<string, unknown> = { uid, name: data.name || name };
      // First sign-in of a HubSpot owner placeholder puts them in rotation (masters stay out),
      // once: the flag is cleared here or when the master sets inRotation by hand.
      if (data.pendingFirstLogin === true) {
        upd.inRotation = role !== "master";
        upd.pendingFirstLogin = FieldValue.delete();
      }
      tx.set(ref, upd, { merge: true });
    } else {
      tx.set(ref, {
        email: id,
        uid,
        name,
        active: true,
        // Masters manage the CRM and stay out of the lead rotation by default.
        inRotation: role !== "master",
        rotationWeight: s.defaultRotationWeight,
        maxActiveLeads: s.defaultMaxActiveLeads,
        activeLeadCount: 0,
        channelsConnected: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  });
  return role;
}

export const onUserCreated = onCreate({ region: REGION }, async (event) => {
  const u = event.data;
  assertAllowedEmail(u?.email, u?.emailVerified ?? false, await getSettings());
});

export const onUserSignedIn = onSignIn({ region: REGION }, async (event) => {
  const u = event.data;
  const s = await getSettings();
  assertAllowedEmail(u?.email, u?.emailVerified ?? false, s);
  const role = await upsertUserOnSignIn(u!.email!, u!.uid, u!.displayName ?? "", s);
  return { sessionClaims: { role } };
});
