import type { Enrollment, ReplyCategory, Settings } from "@crm/shared";
import { addBusinessDays, localDateKeys, localMomentOn } from "./businessTime";

/** A model-extracted return date is trusted only from today up to 6 months ahead (local calendar). */
function plausibleReturnDate(ymd: string | null, now: Date, tz: string): string | null {
  if (!ymd) return null;
  const today = localDateKeys(now, tz).dayKey;
  const [y, m, d] = today.split("-").map(Number);
  const limit = new Date(Date.UTC(y, m - 1 + 6, d)).toISOString().slice(0, 10);
  return ymd >= today && ymd <= limit ? ymd : null;
}

export type ReplyClassification = { category: ReplyCategory; returnDate: string | null };

export type ReplyDecision =
  | { kind: "disqualify" }
  | { kind: "pause_ooo"; resumeAt: Date }
  | { kind: "pause_ooo_limit" }
  | { kind: "real" };

/**
 * What to do with a classified reply (§13.2). `incerta` is treated as `real`. An absence resumes at
 * 09:00 on the return date (or oooPauseDays business days later when there is no usable date); from
 * the (oooMaxResumes + 1)th absence on, the cadence pauses without a date and the SDR is notified.
 */
export function decideReplyAction(
  c: ReplyClassification,
  enrollment: Enrollment | null,
  now: Date,
  s: Settings,
): ReplyDecision {
  switch (c.category) {
    case "negativa":
      return { kind: "disqualify" };
    case "ausencia": {
      if (enrollment && enrollment.oooResumes >= s.oooMaxResumes) return { kind: "pause_ooo_limit" };
      const date = plausibleReturnDate(c.returnDate, now, s.timezone);
      const given = date ? localMomentOn(date, s.businessHours.start, s) : null;
      const resumeAt = given && given.getTime() > now.getTime() ? given : addBusinessDays(now, s.oooPauseDays, s);
      return { kind: "pause_ooo", resumeAt };
    }
    default:
      return { kind: "real" };
  }
}
