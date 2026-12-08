import type { CreditUsage, Settings } from "@crm/shared";

export type CreditKind = "email" | "phone";

/** 'YYYY-MM' of `now` in the given IANA timezone. */
export function monthKey(now: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}`;
}

export function evaluateSpend(
  kind: CreditKind,
  usage: CreditUsage,
  s: Settings,
): { allowed: boolean; crossed80: boolean; reached100: boolean } {
  const cost = s.creditCost[kind];
  const total = usage.emailSpent + usage.phoneSpent;
  const allowed =
    kind === "email"
      ? usage.emailSpent + cost <= s.monthlyCreditCap - s.phoneReserve &&
        total + cost <= s.monthlyCreditCap
      : total + cost <= s.monthlyCreditCap;
  const threshold = s.monthlyCreditCap * s.creditWarnRatio;
  const crossed80 = allowed && total < threshold && total + cost >= threshold;
  const reached100 = kind === "email" && !allowed;
  return { allowed, crossed80, reached100 };
}

/**
 * Email credits still spendable this month, by the same rule as evaluateSpend: email spend
 * stays within cap - phoneReserve and total spend within cap. Never negative.
 */
export function emailRemaining(usage: Pick<CreditUsage, "emailSpent" | "phoneSpent">, s: Settings): number {
  const byReserve = s.monthlyCreditCap - s.phoneReserve - usage.emailSpent;
  const byCap = s.monthlyCreditCap - usage.emailSpent - usage.phoneSpent;
  return Math.max(0, Math.min(byReserve, byCap));
}
