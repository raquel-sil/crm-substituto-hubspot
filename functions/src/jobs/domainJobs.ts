import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { logger } from "firebase-functions/v2";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { parseDomainList, type DomainJob, type DomainJobResult, type UserDoc } from "@crm/shared";
import { requireUser } from "../auth/roles";
import { APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN, REGION } from "../config";
import { createApolloClient, type ApolloClient } from "../integrations/apollo";
import { db, getSettings } from "../services/firestore";
import { ingestPerson, isIngestCandidate } from "../services/ingest";
import type { PhoneDeps } from "../services/phone";

export const MAX_DOMAINS = 200;
const PER_DOMAIN = 10;
const QUEUE = `locations/${REGION}/functions/processDomainTask`;

export type TaskPayload = { jobId: string; domain: string };
export type Enqueue = (task: TaskPayload) => Promise<void>;

const defaultEnqueue: Enqueue = async (task) => {
  await getFunctions().taskQueue(QUEUE).enqueue(task);
};

/** Validates the list, stores the job and enqueues one task per domain. */
export async function createDomainJob(
  rawEmail: string,
  raw: string,
  enqueue: Enqueue = defaultEnqueue,
): Promise<{ jobId: string }> {
  const email = rawEmail.trim().toLowerCase();
  const userSnap = await db.doc(`users/${email}`).get();
  if (!userSnap.exists || (userSnap.data() as UserDoc).active !== true) {
    throw new HttpsError("permission-denied", "Usuário inativo ou não cadastrado");
  }
  const { domains, invalid } = parseDomainList(raw);
  if (domains.length === 0) throw new HttpsError("invalid-argument", "Nenhum domínio válido");
  if (domains.length > MAX_DOMAINS) {
    throw new HttpsError("invalid-argument", `Máximo de ${MAX_DOMAINS} domínios por lista`);
  }
  const ref = db.collection("domainJobs").doc();
  await ref.set({
    uploaderEmail: email,
    domains,
    invalid,
    status: "queued",
    results: {},
    createdAt: FieldValue.serverTimestamp(),
  });
  for (const domain of domains) await enqueue({ jobId: ref.id, domain });
  return { jobId: ref.id };
}

/** Counts one created contact (and the previous owner, once known) as soon as it happens. */
async function bumpCreated(jobId: string, domain: string, previousOwnerEmail: string | null): Promise<void> {
  const ref = db.doc(`domainJobs/${jobId}`);
  const args: unknown[] = [new FieldPath("results", domain, "created"), FieldValue.increment(1)];
  if (previousOwnerEmail) args.push(new FieldPath("results", domain, "previousOwnerEmail"), previousOwnerEmail);
  await (ref.update as (...a: unknown[]) => Promise<unknown>).apply(ref, args);
}

/**
 * Records the end of an attempt for results[domain] and, in the same transaction, completes the
 * job when every domain has a final result (success or last-attempt error): status done + a
 * single notification. `created`/`previousOwnerEmail` are maintained by bumpCreated, so retries
 * keep earlier progress; `skipped` is overwritten and may over-count after a retry (hits already
 * ingested by a previous attempt show up as duplicates). `stopBudget` stops the job.
 */
async function recordResult(
  jobId: string,
  domain: string,
  attempt: { skipped: number; error: string | null; final: boolean },
  stopBudget: boolean,
): Promise<void> {
  const ref = db.doc(`domainJobs/${jobId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const job = snap.data() as DomainJob;
    const prev = job.results?.[domain];
    const isFinal = attempt.error === null || attempt.final;
    // Domains contain dots: address the map entry with a FieldPath, not a dotted string.
    tx.update(
      ref,
      new FieldPath("results", domain, "created"),
      prev?.created ?? 0,
      new FieldPath("results", domain, "previousOwnerEmail"),
      prev?.previousOwnerEmail ?? null,
      new FieldPath("results", domain, "skipped"),
      attempt.skipped,
      new FieldPath("results", domain, "error"),
      attempt.error,
      new FieldPath("results", domain, "final"),
      attempt.error !== null && attempt.final ? true : FieldValue.delete(),
    );
    if (stopBudget) {
      if (job.status !== "done") tx.update(ref, { status: "stopped_budget" });
      return;
    }
    if (job.status === "done" || job.status === "stopped_budget") return;
    const complete = job.domains.every((d) => {
      if (d === domain) return isFinal;
      const r = job.results?.[d];
      return !!r && (r.error === null || r.final === true);
    });
    if (complete) {
      tx.update(ref, { status: "done" });
      tx.create(db.collection("notifications").doc(), {
        to: job.uploaderEmail,
        kind: "domain_job_done",
        message: `Lista de domínios concluída (${job.domains.length} domínios)`,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  });
}

/** Processes one domain of a job; throws on failure so the queue retries (unless last attempt). */
export async function processDomain(
  jobId: string,
  domain: string,
  apollo: ApolloClient,
  now: Date,
  isLastAttempt = false,
  phone?: PhoneDeps,
): Promise<void> {
  const ref = db.doc(`domainJobs/${jobId}`);
  const job = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data() as DomainJob;
    if (data.status === "queued") tx.update(ref, { status: "running" });
    return data;
  });
  if (!job || job.status === "stopped_budget") return;
  const existing = job.results?.[domain];
  if (existing && (existing.error === null || existing.final === true)) return; // duplicate delivery

  const { uploaderEmail } = job;
  let skipped = 0; // non-candidates and any ingest outcome other than created
  let budget = false;
  try {
    const settings = await getSettings();
    // A domain list targets the company itself: only the titles (and the fixed Brazil filter
    // the client always adds) apply, not the employee-range or industry criteria.
    const { hits } = await apollo.searchPeople({
      personTitles: settings.apolloCriteria.personTitles,
      employeeRanges: [],
      industries: [],
      domains: [domain],
      page: 1,
      perPage: PER_DOMAIN,
    });
    for (const hit of hits.slice(0, PER_DOMAIN)) {
      if (!isIngestCandidate(hit)) {
        skipped++;
        continue;
      }
      const r = await ingestPerson(hit, { source: "domain_list", uploaderEmail, apollo, now, phone });
      if (r.outcome === "created") {
        const prevOwner =
          r.previousOwnerEmail && r.previousOwnerEmail !== uploaderEmail ? r.previousOwnerEmail : null;
        await bumpCreated(jobId, domain, prevOwner);
      } else {
        skipped++;
      }
      if (r.outcome === "budget_exhausted") {
        budget = true;
        break;
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await recordResult(jobId, domain, { skipped, error: message, final: isLastAttempt }, false);
    if (isLastAttempt) {
      logger.error("processDomain failed on last attempt", { jobId, domain, message });
      return; // recorded as final; nothing left to retry
    }
    throw e;
  }
  await recordResult(jobId, domain, { skipped, error: null, final: true }, budget);
  logger.info("processDomain", { jobId, domain, skipped, budget });
}

export const submitDomainList = onCall({ region: REGION }, async (req) => {
  const { email } = await requireUser(req);
  const raw = (req.data as { raw?: unknown } | undefined)?.raw;
  if (typeof raw !== "string") throw new HttpsError("invalid-argument", "Lista inválida");
  return createDomainJob(email, raw);
});

export const processDomainTask = onTaskDispatched(
  {
    region: REGION,
    secrets: [APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN],
    timeoutSeconds: 300,
    retryConfig: { maxAttempts: 3 },
    rateLimits: { maxConcurrentDispatches: 2 },
  },
  async (req) => {
    const { jobId, domain } = req.data as TaskPayload;
    const apollo = createApolloClient(APOLLO_API_KEY.value());
    await processDomain(
      jobId,
      domain,
      apollo,
      new Date(),
      (req.retryCount ?? 0) >= 2, // maxAttempts: 3
      { apollo, token: APOLLO_WEBHOOK_TOKEN.value() },
    );
  },
);
