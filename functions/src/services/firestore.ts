import { getApp, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { mergeSettings, type Settings } from "@crm/shared";

export const db = getFirestore(getApps().length ? getApp() : initializeApp());

export async function getSettings(): Promise<Settings> {
  const snap = await db.doc("config/settings").get();
  return mergeSettings(snap.data() as Partial<Settings> | undefined);
}
