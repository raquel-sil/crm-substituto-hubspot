import type { Settings } from "@crm/shared";

/**
 * Business calendar: Monday-Friday, window [start, end) in `settings.timezone`, no holidays.
 * All functions are pure. Offsets come from Intl for the given instant (no hardcoded -03:00).
 */

interface LocalParts {
  y: number;
  m: number; // 1-12
  d: number;
  h: number;
  mi: number;
  sec: number;
  weekday: number; // 0 = Sunday ... 6 = Saturday
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (tz: string) => {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
};

function localParts(date: Date, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(date)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { y: p.year, m: p.month, d: p.day, h: p.hour, mi: p.minute, sec: p.second, weekday };
}

/** Offset (ms) of `tz` from UTC at the given instant. */
function offsetMs(date: Date, tz: string): number {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.sec);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Wall-clock time in `tz` -> instant. */
function fromLocal(
  y: number,
  m: number,
  d: number,
  h: number,
  mi: number,
  sec: number,
  tz: string,
): Date {
  const wall = Date.UTC(y, m - 1, d, h, mi, sec);
  let guess = wall - offsetMs(new Date(wall), tz);
  guess = wall - offsetMs(new Date(guess), tz);
  return new Date(guess);
}

const parseHm = (hm: string): number => {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
};

const isBusinessDay = (weekday: number) => weekday >= 1 && weekday <= 5;

/** Calendar day after (y, m, d). */
function plusCalendarDays(y: number, m: number, d: number, n: number) {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

function openingAt(y: number, m: number, d: number, s: Settings): Date {
  const start = parseHm(s.businessHours.start);
  return fromLocal(y, m, d, Math.floor(start / 60), start % 60, 0, s.timezone);
}

/** `from` itself if inside the window, otherwise the next window opening. */
export function nextBusinessMoment(from: Date, s: Settings): Date {
  const p = localParts(from, s.timezone);
  const minutes = p.h * 60 + p.mi + p.sec / 60;
  const start = parseHm(s.businessHours.start);
  const end = parseHm(s.businessHours.end);
  if (isBusinessDay(p.weekday)) {
    if (minutes >= start && minutes < end) return from;
    if (minutes < start) return openingAt(p.y, p.m, p.d, s);
  }
  let day = plusCalendarDays(p.y, p.m, p.d, 1);
  while (!isBusinessDay(new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay())) {
    day = plusCalendarDays(day.y, day.m, day.d, 1);
  }
  return openingAt(day.y, day.m, day.d, s);
}

/** Adds business days keeping the local time of day, then snaps into the window. */
export function addBusinessDays(from: Date, days: number, s: Settings): Date {
  const p = localParts(from, s.timezone);
  let day = { y: p.y, m: p.m, d: p.d };
  let remaining = days;
  while (remaining > 0) {
    day = plusCalendarDays(day.y, day.m, day.d, 1);
    if (isBusinessDay(new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay())) remaining--;
  }
  const moved = fromLocal(day.y, day.m, day.d, p.h, p.mi, p.sec, s.timezone);
  return nextBusinessMoment(moved, s);
}

/** Adds hours counting only time inside the window. */
export function addBusinessHours(from: Date, hours: number, s: Settings): Date {
  const end = parseHm(s.businessHours.end);
  let cursor = nextBusinessMoment(from, s);
  let remaining = hours * 3_600_000;
  for (;;) {
    const p = localParts(cursor, s.timezone);
    const windowEnd = fromLocal(p.y, p.m, p.d, Math.floor(end / 60), end % 60, 0, s.timezone);
    const available = windowEnd.getTime() - cursor.getTime();
    if (remaining <= available) return new Date(cursor.getTime() + remaining);
    remaining -= available;
    cursor = nextBusinessMoment(windowEnd, s);
  }
}

/** Integer seconds between minSpacingSeconds and maxSpacingSeconds (inclusive). */
export function randomSpacingSeconds(s: Settings, rnd: () => number = Math.random): number {
  const { minSpacingSeconds: min, maxSpacingSeconds: max } = s.limits;
  return min + Math.floor(rnd() * (max - min + 1));
}

/** Opening of the first business window at or after local midnight `daysAhead` calendar days from `from`. */
export function nextBusinessDayOpening(from: Date, daysAhead: number, s: Settings): Date {
  const p = localParts(from, s.timezone);
  const day = plusCalendarDays(p.y, p.m, p.d, daysAhead);
  return nextBusinessMoment(fromLocal(day.y, day.m, day.d, 0, 0, 0, s.timezone), s);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Calendar day key (YYYY-MM-DD), ISO week key (YYYY-Www) and weekday (0 = Sunday) of `date` in `tz`. */
export function localDateKeys(
  date: Date,
  tz: string,
): { dayKey: string; weekKey: string; weekday: number } {
  const p = localParts(date, tz);
  const t = new Date(Date.UTC(p.y, p.m - 1, p.d));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); // Thursday of the ISO week
  const week = Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  return {
    dayKey: `${p.y}-${pad2(p.m)}-${pad2(p.d)}`,
    weekKey: `${t.getUTCFullYear()}-W${pad2(week)}`,
    weekday: p.weekday,
  };
}

/** Local wall-clock `hm` ("HH:MM") on calendar day `ymd` ("YYYY-MM-DD") in the settings timezone; null if `ymd` is not a valid date. */
export function localMomentOn(ymd: string, hm: string, s: Settings): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  const mins = parseHm(hm);
  return fromLocal(y, mo, d, Math.floor(mins / 60), mins % 60, 0, s.timezone);
}
