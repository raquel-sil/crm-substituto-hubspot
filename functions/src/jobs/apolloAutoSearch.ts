import { createHash, randomUUID } from "node:crypto";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onCall } from "firebase-functions/v2/https";
import { requireMaster } from "../auth/roles";
import { APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN, REGION } from "../config";
import { createApolloClient, type ApolloClient } from "../integrations/apollo";
import type { Settings } from "@crm/shared";
import { db, getSettings } from "../services/firestore";
import { ingestPerson, isIngestCandidate } from "../services/ingest";
import type { PhoneDeps } from "../services/phone";

const PER_PAGE = 100;
const MAX_PAGES = 500; // Apollo pagination limit
const TIME_BUDGET_MS = 480_000;
const LEASE_TTL_MS = 10 * 60_000;

export type AutoSearchResult = {
  created: number;
  stoppedBy: "target" | "budget" | "no_owner" | "exhausted" | "time" | "busy";
};

export interface AutoSearchOptions {
  /** Injectable clock (ms) for the time budget. */
  clock?: () => number;
  timeBudgetMs?: number;
  /** Phone request deps for LinkedIn-only leads. */
  phone?: PhoneDeps;
}

type Cursor = { criteriaHash?: string; page?: number; day?: string; createdToday?: number };

function dayKey(now: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

const STOP_MESSAGE = {
  no_owner: "Busca automática parada: nenhum SDR disponível no rodízio",
  budget: "Busca automática parada: teto de créditos atingido",
} as const;

/**
 * Tells the masters the auto search stopped for lack of an SDR or credits, at most once per
 * day per reason (last notified day kept in system/apolloNotices).
 */
async function notifySearchStopped(reason: keyof typeof STOP_MESSAGE, day: string, s: Settings): Promise<void> {
  const ref = db.doc("system/apolloNotices");
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data()![reason] === day) return;
    tx.set(ref, { [reason]: day }, { merge: true });
    for (const to of s.masterEmails) {
      tx.create(db.collection("notifications").doc(), {
        to,
        kind: "search_stopped",
        message: STOP_MESSAGE[reason],
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  });
}

/** Takes system/apolloRun if free or expired; returns the holder id, or null when busy. */
async function acquireLease(now: Date): Promise<string | null> {
  const ref = db.doc("system/apolloRun");
  const holder = randomUUID();
  const ok = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const exp = snap.exists ? (snap.data()!.expiresAt as Timestamp | undefined) : undefined;
    if (exp && exp.toMillis() > now.getTime()) return false;
    tx.set(ref, { holder, expiresAt: Timestamp.fromMillis(now.getTime() + LEASE_TTL_MS) });
    return true;
  });
  return ok ? holder : null;
}

async function releaseLease(holder: string): Promise<void> {
  const ref = db.doc("system/apolloRun");
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data()!.holder === holder) tx.delete(ref);
  });
}

export async function runAutoSearch(
  now: Date,
  apollo: ApolloClient,
  opts: AutoSearchOptions = {},
): Promise<AutoSearchResult> {
  const holder = await acquireLease(now);
  if (!holder) return { created: 0, stoppedBy: "busy" };
  try {
    return await search(now, apollo, opts);
  } finally {
    await releaseLease(holder);
  }
}

async function search(now: Date, apollo: ApolloClient, opts: AutoSearchOptions): Promise<AutoSearchResult> {
  const clock = opts.clock ?? Date.now;
  const budgetMs = opts.timeBudgetMs ?? TIME_BUDGET_MS;
  const startedAt = clock();
  const timeUp = () => clock() - startedAt >= budgetMs;

  const settings = await getSettings();
  const criteria = settings.apolloCriteria;
  const criteriaHash = createHash("sha256").update(JSON.stringify(criteria)).digest("hex");
  const cursorRef = db.doc("system/apolloCursor");
  const stored = ((await cursorRef.get()).data() ?? {}) as Cursor;
  const today = dayKey(now, settings.timezone);
  let createdToday = stored.day === today ? (stored.createdToday ?? 0) : 0;
  const remaining = settings.dailyLeadTarget - createdToday;
  if (remaining <= 0) return { created: 0, stoppedBy: "target" };

  let page = stored.criteriaHash === criteriaHash && stored.page && stored.page > 0 ? stored.page : 1;
  let nextPage = page;
  const saveCursor = () =>
    cursorRef.set({
      criteriaHash,
      page: nextPage > MAX_PAGES ? 1 : nextPage,
      day: today,
      createdToday,
      updatedAt: FieldValue.serverTimestamp(),
    });

  const counts: Record<string, number> = {};
  let created = 0;
  let skippedNoEmail = 0; // hits that are not ingest candidates (no e-mail and no direct-phone signal)
  let stoppedBy: AutoSearchResult["stoppedBy"] = "exhausted";

  try {
    search: while (page <= MAX_PAGES) {
      if (timeUp()) {
        stoppedBy = "time";
        break;
      }
      nextPage = page;
      const { hits, totalPages } = await apollo.searchPeople({ ...criteria, page, perPage: PER_PAGE });
      for (let i = 0; i < hits.length; i++) {
        if (timeUp()) {
          stoppedBy = "time";
          break search;
        }
        const h = hits[i]!;
        if (!isIngestCandidate(h)) {
          skippedNoEmail++;
          continue;
        }
        const { outcome } = await ingestPerson(h, { source: "apollo_auto", apollo, now, phone: opts.phone });
        counts[outcome] = (counts[outcome] ?? 0) + 1;
        if (outcome === "created") {
          created++;
          createdToday++;
        }
        const stop: AutoSearchResult["stoppedBy"] | null =
          outcome === "created" && created >= remaining
            ? "target"
            : outcome === "budget_exhausted"
              ? "budget"
              : outcome === "no_owner_available"
                ? "no_owner"
                : null;
        if (stop) {
          stoppedBy = stop;
          // Resume on the same page unless it was fully read (already-seen hits cost nothing).
          nextPage = i === hits.length - 1 ? page + 1 : page;
          break search;
        }
      }
      nextPage = page + 1;
      await saveCursor();
      if (hits.length === 0 || page >= Math.min(totalPages, MAX_PAGES)) {
        nextPage = 1; // exhausted: start over next run
        break;
      }
      page++;
    }
  } finally {
    // Also runs when Apollo throws: keep progress and the day's count.
    await saveCursor();
  }

  logger.info("apolloAutoSearch", { created, stoppedBy, skippedNoEmail, outcomes: counts });
  if (stoppedBy === "no_owner" || stoppedBy === "budget") await notifySearchStopped(stoppedBy, today, settings);
  return { created, stoppedBy };
}

export const apolloAutoSearch = onSchedule(
  {
    schedule: "0 8 * * 1-5",
    timeZone: "America/Sao_Paulo",
    region: REGION,
    timeoutSeconds: 540,
    secrets: [APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN],
  },
  async () => {
    const apollo = createApolloClient(APOLLO_API_KEY.value());
    await runAutoSearch(new Date(), apollo, { phone: { apollo, token: APOLLO_WEBHOOK_TOKEN.value() } });
  },
);

export const runApolloSearchNow = onCall(
  { region: REGION, timeoutSeconds: 540, secrets: [APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN] },
  async (req) => {
    await requireMaster(req);
    const apollo = createApolloClient(APOLLO_API_KEY.value());
    return runAutoSearch(new Date(), apollo, { phone: { apollo, token: APOLLO_WEBHOOK_TOKEN.value() } });
  },
);
