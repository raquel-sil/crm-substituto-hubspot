const TZ = "America/Sao_Paulo";

/** YYYY-MM in America/Sao_Paulo. */
export function monthKey(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" }).formatToParts(now);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  return `${y}-${m}`;
}

/** Instant of 00:00 on day 1 of the Sao Paulo month (UTC-3 year-round: Brazil has had no DST since 2019). */
export function monthStart(now: Date = new Date()): Date {
  const [y, m] = monthKey(now).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 1, 3, 0, 0));
}
