import { db } from "./firestore";

/** allContactsDisqualified = the company has at least one contact and all are desqualificado. */
export async function recomputeCompanyFlags(domain: string): Promise<void> {
  const ref = db.doc(`companies/${domain}`);
  if (!(await ref.get()).exists) return;
  const contacts = await db.collection("contacts").where("companyDomain", "==", domain).get();
  const all = !contacts.empty && contacts.docs.every((d) => d.data().status === "desqualificado");
  await ref.update({ allContactsDisqualified: all });
}
