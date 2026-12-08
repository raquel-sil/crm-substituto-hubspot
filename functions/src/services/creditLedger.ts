import { FieldValue } from "firebase-admin/firestore";
import type { CreditUsage } from "@crm/shared";
import { evaluateSpend, monthKey, type CreditKind } from "../domain/credits";
import { db, getSettings } from "./firestore";

/**
 * Read-only check (no reservation): can one email match plus one phone reveal both still be
 * paid this month? Used before spending a match credit on a lead that also needs a phone.
 */
export async function canAffordEmailAndPhone(now: Date): Promise<boolean> {
  const s = await getSettings();
  const snap = await db.doc(`creditUsage/${monthKey(now, s.timezone)}`).get();
  const u = snap.exists ? (snap.data() as CreditUsage) : { emailSpent: 0, phoneSpent: 0 };
  const { email, phone } = s.creditCost;
  return (
    u.emailSpent + email <= s.monthlyCreditCap - s.phoneReserve &&
    u.emailSpent + u.phoneSpent + email + phone <= s.monthlyCreditCap
  );
}

/**
 * Atomically reserves credits for one Apollo call. Creates the month doc if missing and
 * writes alert notifications inside the same transaction (retries can't duplicate them).
 */
export async function reserveCredits(kind: CreditKind, now: Date): Promise<{ allowed: boolean }> {
  const s = await getSettings();
  const month = monthKey(now, s.timezone);
  const ref = db.doc(`creditUsage/${month}`);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const usage: CreditUsage = snap.exists
      ? (snap.data() as CreditUsage)
      : { month, emailSpent: 0, phoneSpent: 0, warned80: false, warned100: false };

    const r = evaluateSpend(kind, usage, s);
    const notify = (nk: "credit_80" | "credit_100", message: string) => {
      for (const to of s.masterEmails) {
        tx.create(db.collection("notifications").doc(), {
          to,
          kind: nk,
          message,
          read: false,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
    };

    const next: CreditUsage = { ...usage };
    if (r.allowed) {
      if (kind === "email") next.emailSpent += s.creditCost.email;
      else next.phoneSpent += s.creditCost.phone;
    }
    if (r.crossed80 && !usage.warned80) {
      next.warned80 = true;
      notify("credit_80", `Créditos Apollo de ${month} atingiram 80% do teto.`);
    }
    if (r.reached100 && !usage.warned100) {
      next.warned100 = true;
      notify("credit_100", `Créditos Apollo de ${month}: teto de e-mails atingido, buscas bloqueadas.`);
    }

    tx.set(ref, next);
    return { allowed: r.allowed };
  }, { maxAttempts: 50 }); // single hot doc: default 5 attempts aborts under contention
}
