import { Timestamp } from "firebase-admin/firestore";
import type { Settings } from "@crm/shared";
import {
  localDateKeys,
  nextBusinessDayOpening,
  nextBusinessMoment,
  randomSpacingSeconds,
} from "../domain/businessTime";
import { db, getSettings } from "./firestore";

export type ActionKind = "invite" | "message" | "comment" | "profile_view" | "email";
export type ReserveResult = { allowed: true } | { allowed: false; retryAt: Date };

const DAILY_LIMIT: Record<ActionKind, keyof Settings["limits"]> = {
  invite: "invitesPerDay",
  message: "messagesPerDay",
  comment: "commentsPerDay",
  profile_view: "profileViewsPerDay",
  email: "emailsPerDay",
};

const UNKNOWN_ACCOUNT_RETRY_MS = 3_600_000;

/**
 * Reserves one action for a Unipile account: enforces spacing, the daily cap (and the weekly
 * cap for invites) and, if allowed, bumps the counters and schedules `nextActionAt`.
 * Everything happens in a single transaction, so concurrent callers can never exceed a cap.
 * An unknown account is denied (retry in 1h): reserving for it is a bug upstream.
 * `followUp`: the action completes one just reserved in the same step (the invite right after
 * its profile view), so the spacing check is skipped; the caps and the new spacing still apply.
 */
export async function reserveAction(
  accountId: string,
  kind: ActionKind,
  now: Date,
  rnd: () => number = Math.random,
  opts: { followUp?: boolean; dryRun?: boolean } = {},
): Promise<ReserveResult> {
  const settings = await getSettings();
  const keys = localDateKeys(now, settings.timezone);
  const dayLimit = settings.limits[DAILY_LIMIT[kind]];
  const accountRef = db.doc(`unipileAccounts/${accountId}`);
  const dayRef = db.doc(`accountUsage/${accountId}_${keys.dayKey}`);
  const weekRef = db.doc(`accountUsage/${accountId}_${keys.weekKey}`);

  return db.runTransaction(async (tx): Promise<ReserveResult> => {
    const [accountSnap, daySnap, weekSnap] = await Promise.all([
      tx.get(accountRef),
      tx.get(dayRef),
      tx.get(weekRef),
    ]);
    if (!accountSnap.exists) {
      return { allowed: false, retryAt: new Date(now.getTime() + UNKNOWN_ACCOUNT_RETRY_MS) };
    }

    const nextActionAt = accountSnap.data()?.nextActionAt as Timestamp | null | undefined;
    if (!opts.followUp && nextActionAt && now.getTime() < nextActionAt.toMillis()) {
      return { allowed: false, retryAt: nextBusinessMoment(nextActionAt.toDate(), settings) };
    }

    const dayCount = (daySnap.data()?.[kind] as number | undefined) ?? 0;
    const weekCount = (weekSnap.data()?.[kind] as number | undefined) ?? 0;

    if (kind === "invite" && weekCount >= settings.limits.invitesPerWeek) {
      const daysToMonday = (8 - keys.weekday) % 7 || 7;
      return { allowed: false, retryAt: nextBusinessDayOpening(now, daysToMonday, settings) };
    }
    if (dayCount >= dayLimit) {
      return { allowed: false, retryAt: nextBusinessDayOpening(now, 1, settings) };
    }

    if (opts.dryRun) return { allowed: true };
    const spacingMs = randomSpacingSeconds(settings, rnd) * 1000;
    tx.set(dayRef, { [kind]: dayCount + 1 }, { merge: true });
    if (kind === "invite") tx.set(weekRef, { [kind]: weekCount + 1 }, { merge: true });
    tx.update(accountRef, { nextActionAt: Timestamp.fromMillis(now.getTime() + spacingMs) });
    return { allowed: true };
  }, { maxAttempts: 25 });
}

/** Would reserveAction allow this action now? Read-only (`dryRun`): no counter or spacing is touched. */
export function checkAction(accountId: string, kind: ActionKind, now: Date): Promise<ReserveResult> {
  return reserveAction(accountId, kind, now, Math.random, { dryRun: true });
}
