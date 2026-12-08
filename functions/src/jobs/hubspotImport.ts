import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { logger } from "firebase-functions/v2";
import { onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import {
  isBrazilLocation,
  type ActivityHistory,
  type Contact,
  type HubspotImportPhase,
  type Settings,
} from "@crm/shared";
import { HttpsError } from "firebase-functions/v2/https";
import { requireMaster } from "../auth/roles";
import { HUBSPOT_TOKEN, REGION } from "../config";
import { mapCompany, mapContact, mapDeal } from "../domain/hubspotMap";
import {
  createHubspotClient,
  type HubspotClient,
  type HubspotEngagement,
  type HubspotRecord,
  type RecordPage,
} from "../integrations/hubspot";
import { recomputeCompanyFlags } from "../services/companyFlags";
import { db, getSettings } from "../services/firestore";

const CHUNK = 400; // Firestore batch limit is 500 writes
const OWNER_DOMAIN = "@startrh.io";
const STALE_MS = 35 * 60_000; // task timeout is 30 min; the heartbeat is refreshed on every page
const TIME_BUDGET_MS = 1_500_000; // of the 1800 s task timeout; the rest is margin to checkpoint
const HISTORY_PAGE = 50;
const FLAGS_PAGE = 100;
const FLAGS_PARALLEL = 20;
const QUEUE = `locations/${REGION}/functions/runHubspotImportTask`;

export interface ImportCounts {
  companies: number;
  contacts: number;
  deals: number;
  dnc: number;
  skipped: number;
}

type Mode = "full" | "incremental";
type WriteOp = (b: FirebaseFirestore.WriteBatch) => void;

export interface SliceOptions {
  /** Injectable clock (ms) for the time budget. */
  clock?: () => number;
  /** Work time per task run before checkpointing and re-enqueueing. */
  budgetMs?: number;
}

export type Enqueue = (task: { importId: string }) => Promise<void>;
const defaultEnqueue: Enqueue = async (task) => {
  await getFunctions().taskQueue(QUEUE).enqueue(task);
};

class Writes {
  private ops: WriteOp[] = [];
  get size(): number {
    return this.ops.length;
  }
  add(op: WriteOp): void {
    this.ops.push(op);
  }
  async flush(): Promise<void> {
    for (let i = 0; i < this.ops.length; i += CHUNK) {
      const batch = db.batch();
      for (const op of this.ops.slice(i, i + CHUNK)) op(batch);
      await batch.commit();
    }
    this.ops = [];
  }
}

const isEmpty = (v: unknown): boolean => v === undefined || v === null || v === "";
const zeroCounts = (): ImportCounts => ({ companies: 0, contacts: 0, deals: 0, dnc: 0, skipped: 0 });

function parseTime(v: string | null | undefined, fallback: Date): Timestamp {
  if (v) {
    const ms = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
    if (Number.isFinite(ms)) return Timestamp.fromMillis(ms);
  }
  return Timestamp.fromDate(fallback);
}

function engagementBody(e: HubspotEngagement): string {
  const p = e.properties;
  const parts =
    e.type === "note"
      ? [p.hs_note_body]
      : e.type === "email"
        ? [p.hs_email_subject, p.hs_email_text]
        : e.type === "call"
          ? [p.hs_call_title, p.hs_call_body]
          : [p.hs_meeting_title, p.hs_meeting_body];
  return parts.filter((x): x is string => !!x).join("\n");
}

/** Maps HubSpot owner ids to @startrh.io emails and creates missing user placeholders. */
async function loadOwners(client: HubspotClient, now: Date, s: Settings): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  for await (const o of client.listOwners()) {
    const email = o.email.trim().toLowerCase();
    // Only company addresses are trusted as owners.
    if (email.endsWith(OWNER_DOMAIN) && email.length > OWNER_DOMAIN.length) owners.set(o.id, email);
  }
  const w = new Writes();
  for (const email of new Set(owners.values())) {
    const ref = db.doc(`users/${email}`);
    if ((await ref.get()).exists) continue;
    w.add((b) =>
      b.create(ref, {
        email,
        uid: null,
        name: email.split("@")[0],
        active: true,
        inRotation: false,
        pendingFirstLogin: true, // enters rotation at first sign-in (unless set by hand before)
        rotationWeight: s.defaultRotationWeight,
        maxActiveLeads: s.defaultMaxActiveLeads,
        activeLeadCount: 0,
        channelsConnected: false,
        createdAt: Timestamp.fromDate(now),
      }),
    );
  }
  await w.flush();
  return owners;
}

async function notifyMasters(kind: "import_done" | "import_failed", message: string, s: Settings): Promise<void> {
  const batch = db.batch();
  for (const to of s.masterEmails) {
    batch.create(db.collection("notifications").doc(), {
      to,
      kind,
      message,
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
}

/**
 * State of one task run. Everything that must survive a re-enqueue lives on hubspotImports/{id}
 * (phase, cursor, counts) or in its subcollections: `domains/{domain}` (companies whose flags
 * and open deal count must be recomputed) and `contacts/{contactId}` (contacts whose history
 * must be read).
 */
class ImportRun {
  readonly w = new Writes();
  readonly domainByHsCompany = new Map<string, string | null>();
  readonly ownerByDomain = new Map<string, string | null>();
  readonly seenEmails = new Set<string>();
  readonly dncWritten = new Set<string>();
  /** Companies created by this run but maybe not flushed yet (two HubSpot records, one domain). */
  readonly createdDomains = new Set<string>();

  constructor(
    readonly ref: FirebaseFirestore.DocumentReference,
    readonly client: HubspotClient,
    readonly runAt: Date,
    readonly since: Date | undefined,
    readonly s: Settings,
    readonly owners: Map<string, string>,
    readonly counts: ImportCounts,
  ) {}

  touchDomain(domain: string, deals = false): void {
    const ref = this.ref.collection("domains").doc(domain);
    this.w.add((b) => b.set(ref, deals ? { deals: true } : {}, { merge: true }));
  }

  async resolveCompany(hsId: string | null | undefined): Promise<string | null> {
    if (!hsId) return null;
    if (this.domainByHsCompany.has(hsId)) return this.domainByHsCompany.get(hsId) ?? null;
    const q = await db.collection("companies").where("hubspotId", "==", hsId).limit(1).get();
    const domain = q.empty ? null : q.docs[0]!.id;
    if (domain) this.ownerByDomain.set(domain, (q.docs[0]!.data().ownerEmail as string | null) ?? null);
    this.domainByHsCompany.set(hsId, domain);
    return domain;
  }

  async company(raw: HubspotRecord): Promise<void> {
    const { w, counts, runAt } = this;
    const m = mapCompany(raw, this.owners);
    if (!m) {
      counts.skipped++;
      return;
    }
    const domain = m.domain!;
    this.domainByHsCompany.set(raw.id, domain);
    const ref = db.doc(`companies/${domain}`);
    if (this.createdDomains.has(domain)) {
      counts.companies++;
      return;
    }
    const snap = await ref.get();
    if (!snap.exists) {
      this.createdDomains.add(domain);
      this.ownerByDomain.set(domain, m.ownerEmail ?? null);
      w.add((b) =>
        b.create(ref, {
          domain,
          name: m.name,
          nameLower: m.nameLower,
          apolloOrgId: null,
          hubspotId: raw.id,
          ownerEmail: m.ownerEmail ?? null,
          ownershipAnchorAt: m.ownerEmail ? Timestamp.fromDate(runAt) : null,
          activeCadenceCount: 0,
          openDealCount: 0,
          allContactsDisqualified: false,
          source: "hubspot",
          createdAt: Timestamp.fromDate(runAt),
          updatedAt: Timestamp.fromDate(runAt),
        }),
      );
    } else {
      const cur = snap.data()!;
      this.ownerByDomain.set(domain, cur.ownerEmail ?? null);
      const upd: Record<string, unknown> = {};
      if (isEmpty(cur.hubspotId)) upd.hubspotId = raw.id;
      if (isEmpty(cur.name)) {
        upd.name = m.name;
        upd.nameLower = m.nameLower;
      }
      // Existing CRM owner always wins; HubSpot only fills a company that was never linked
      // and has no owner (so a company released to rotation is not re-owned by later syncs).
      if (isEmpty(cur.ownerEmail) && isEmpty(cur.hubspotId) && m.ownerEmail) {
        upd.ownerEmail = m.ownerEmail;
        upd.ownershipAnchorAt = Timestamp.fromDate(runAt);
        this.ownerByDomain.set(domain, m.ownerEmail);
      }
      if (Object.keys(upd).length) w.add((b) => b.update(ref, { ...upd, updatedAt: Timestamp.fromDate(runAt) }));
    }
    counts.companies++;
  }

  /** Do-not-contact keys are written whether or not the contact itself is imported. */
  async writeDnc(keys: string[]): Promise<void> {
    if (!keys.length) return;
    this.counts.dnc += keys.length;
    const fresh = keys.filter((k) => !this.dncWritten.has(k));
    if (!fresh.length) return;
    const refs = fresh.map((key) => db.doc(`doNotContact/${key}`));
    const snaps = await db.getAll(...refs);
    snaps.forEach((snap, i) => {
      this.dncWritten.add(fresh[i]!);
      if (!snap.exists) {
        const key = fresh[i]!;
        this.w.add((b) => b.create(refs[i]!, { key, reason: "hubspot", createdAt: Timestamp.fromDate(this.runAt) }));
      }
    });
  }

  async contact(raw: HubspotRecord): Promise<void> {
    const { w, counts, runAt } = this;
    const { contact: m, dnc } = mapContact(raw, this.owners, this.s);
    await this.writeDnc(dnc);
    const email = m.email ?? null;
    if (email && this.seenEmails.has(email)) {
      counts.skipped++;
      return;
    }

    let existing = (await db.collection("contacts").where("hubspotId", "==", raw.id).limit(1).get()).docs[0];
    if (!existing && email) {
      existing = (await db.collection("contacts").where("email", "==", email).limit(1).get()).docs[0];
      // Another HubSpot record already holds this email (seen in an earlier run of this import
      // or an earlier import): duplicate, as within one run.
      const otherHs = existing?.data().hubspotId as string | null | undefined;
      if (existing && !isEmpty(otherHs) && otherHs !== raw.id) {
        this.seenEmails.add(email);
        counts.skipped++;
        return;
      }
    }

    let ref: FirebaseFirestore.DocumentReference;
    if (existing) {
      ref = existing.ref;
      const cur = existing.data() as Partial<Contact>;
      const upd: Record<string, unknown> = {};
      if (cur.companyDomain) this.touchDomain(cur.companyDomain);
      if (isEmpty(cur.hubspotId)) upd.hubspotId = raw.id;
      for (const k of ["firstName", "lastName", "title", "email", "linkedinSlug", "country"] as const) {
        if (isEmpty(cur[k]) && !isEmpty(m[k])) upd[k] = m[k];
      }
      if (isEmpty(cur.ownerEmail) && m.ownerEmail) upd.ownerEmail = m.ownerEmail;
      // Status only ever moves to desqualificado; "novo" never overwrites CRM progress.
      if (m.status === "desqualificado" && cur.status !== "desqualificado") upd.status = "desqualificado";
      const blocked = cur.cadenceBlocked ?? null;
      const stillEnrolled = raw.properties?.hs_sequences_is_enrolled === "true";
      // Only nao_contatar and hubspot_sequence come from HubSpot; location is derived from the
      // merged country (CRM value wins), as mapContact does.
      const country = (cur.country || m.country || "").trim();
      const location: Contact["cadenceBlocked"] = !country
        ? "localizacao_desconhecida"
        : !isBrazilLocation(country)
          ? "exterior"
          : null;
      if (m.cadenceBlocked === "nao_contatar") {
        if (blocked !== "nao_contatar") upd.cadenceBlocked = "nao_contatar";
      } else if (blocked === "hubspot_sequence" && !stillEnrolled) {
        upd.cadenceBlocked = location;
      } else if (blocked === null) {
        const next = location ?? (stillEnrolled ? "hubspot_sequence" : null);
        if (next) upd.cadenceBlocked = next;
      }
      if (Object.keys(upd).length) w.add((b) => b.update(ref, upd));
    } else {
      const domain = await this.resolveCompany(raw.properties?.associatedcompanyid);
      if (!domain) {
        counts.skipped++;
        return;
      }
      ref = db.collection("contacts").doc();
      const data = {
        companyDomain: domain,
        firstName: m.firstName ?? "",
        lastName: m.lastName ?? "",
        title: m.title ?? "",
        email,
        emailStatus: null,
        linkedinSlug: m.linkedinSlug ?? null,
        country: m.country ?? null,
        apolloPersonId: null,
        apolloPersonIds: [],
        hubspotId: raw.id,
        // No @startrh.io owner on the company or the contact: unowned (never "").
        ownerEmail: this.ownerByDomain.get(domain) || m.ownerEmail || null,
        status: m.status,
        cadenceBlocked: m.cadenceBlocked ?? null,
        source: "hubspot",
        notes: "",
        linkedinProviderId: null,
        activeEnrollmentId: null,
        phone: null,
        phoneRequestedAt: null,
        createdAt: Timestamp.fromDate(runAt),
      };
      w.add((b) => b.create(ref, data));
      this.touchDomain(domain);
    }
    if (email) this.seenEmails.add(email);
    const marker = this.ref.collection("contacts").doc(ref.id);
    w.add((b) => b.set(marker, { hubspotId: raw.id }));
    counts.contacts++;
  }

  async deal(raw: HubspotRecord): Promise<void> {
    const m = mapDeal(raw, this.owners);
    const companyDomain = await this.resolveCompany(m.companyHubspotId);
    if (companyDomain) this.touchDomain(companyDomain, true);
    const contactIds: string[] = [];
    for (const hs of m.contactHubspotIds) {
      const q = await db.collection("contacts").where("hubspotId", "==", hs).limit(1).get();
      if (!q.empty) contactIds.push(q.docs[0]!.id);
    }
    const existing = (await db.collection("deals").where("hubspotId", "==", m.hubspotId).limit(1).get()).docs[0];
    const ref = existing ? existing.ref : db.collection("deals").doc();
    const data = {
      hubspotId: m.hubspotId,
      name: m.name,
      amount: m.amount,
      hubspotStage: m.hubspotStage,
      ownerEmail: m.ownerEmail,
      companyDomain,
      contactIds,
      source: "hubspot",
      updatedAt: Timestamp.fromDate(this.runAt),
    };
    this.w.add((b) => b.set(ref, data));
    this.counts.deals++;
  }

  async history(contactId: string, hubspotId: string): Promise<void> {
    const ref = db.doc(`contacts/${contactId}`);
    for await (const e of this.client.listEngagements(hubspotId)) {
      const doc: ActivityHistory = {
        type: e.type,
        occurredAt: parseTime(e.properties.hs_timestamp, this.runAt),
        body: engagementBody(e),
        hubspotId: e.id,
      };
      this.w.add((b) => b.set(ref.collection("history").doc(`${e.type}_${e.id}`), doc));
      if (this.w.size >= CHUNK) await this.w.flush();
    }
  }

  async flags(domain: string, deals: boolean, closedStages: Set<string>): Promise<void> {
    const ref = db.doc(`companies/${domain}`);
    if (deals && (await ref.get()).exists) {
      const q = await db.collection("deals").where("companyDomain", "==", domain).get();
      const open = q.docs.filter((d) => !closedStages.has(String(d.data().hubspotStage))).length;
      await ref.update({ openDealCount: open });
    }
    await recomputeCompanyFlags(domain);
  }
}

const NEXT_PHASE: Record<HubspotImportPhase, HubspotImportPhase | null> = {
  owners: "companies",
  companies: "contacts",
  contacts: "deals",
  deals: "history",
  history: "flags",
  flags: null,
};

export type SliceResult = { status: "done" | "continued" | "failed" | "missing"; counts: ImportCounts };

/**
 * Runs one task's share of an import: from the stored checkpoint until the phases are done or
 * the time budget is used, saving the checkpoint (and heartbeat) after every page. When time is
 * up it re-enqueues itself with the same import id. The last phase writes lastSyncAt and the
 * notifications. Errors mark the import failed, notify the masters and are rethrown.
 */
export async function runImportSlice(
  importId: string,
  client: HubspotClient,
  now: Date,
  opts: SliceOptions = {},
  enqueue: Enqueue = defaultEnqueue,
): Promise<SliceResult> {
  const ref = db.doc(`hubspotImports/${importId}`);
  const snap = await ref.get();
  if (!snap.exists) return { status: "missing", counts: zeroCounts() };
  const doc = snap.data()!;
  const counts: ImportCounts = { ...zeroCounts(), ...(doc.counts ?? {}) };
  if (doc.status === "done" || doc.status === "failed") return { status: doc.status, counts }; // duplicate delivery

  const clock = opts.clock ?? Date.now;
  const started = clock();
  const budgetMs = opts.budgetMs ?? TIME_BUDGET_MS;
  const timeUp = () => clock() - started >= budgetMs;
  const beat = () => Timestamp.fromMillis(now.getTime() + (clock() - started));

  const mode = doc.mode as Mode;
  const runAt = (doc.createdAt as Timestamp | undefined)?.toDate() ?? now;
  const since = (doc.since as Timestamp | null | undefined)?.toDate();
  let phase = (doc.phase as HubspotImportPhase | undefined) ?? "owners";
  let cursor = (doc.cursor as string | null | undefined) ?? null;

  await ref.update({
    status: "running",
    heartbeatAt: beat(),
    ...(doc.status === "queued" ? { startedAt: Timestamp.fromDate(now) } : {}),
  });

  const s = await getSettings();
  try {
    const owners = await loadOwners(client, runAt, s);
    const run = new ImportRun(ref, client, runAt, since, s, owners, counts);
    let closedStages: Set<string> | null = null;

    const checkpoint = async (next: string | null) => {
      await run.w.flush();
      cursor = next;
      if (cursor === null) phase = NEXT_PHASE[phase] ?? phase;
      await ref.update({ phase, cursor, counts, heartbeatAt: beat() });
    };
    const recordPages = async (
      fetchPage: (after: string | null, since?: Date) => Promise<RecordPage>,
      each: (r: HubspotRecord) => Promise<void>,
    ) => {
      const page = await fetchPage(cursor, since);
      for (const r of page.results) await each(r);
      await checkpoint(page.after);
    };

    for (;;) {
      if (phase === "owners") {
        await checkpoint(null); // placeholders were created by loadOwners
      } else if (phase === "companies") {
        await recordPages(client.companiesPage, (r) => run.company(r));
      } else if (phase === "contacts") {
        await recordPages(client.contactsPage, (r) => run.contact(r));
      } else if (phase === "deals") {
        await recordPages(client.dealsPage, (r) => run.deal(r));
      } else if (phase === "history") {
        let q = ref.collection("contacts").orderBy(FieldPath.documentId()).limit(HISTORY_PAGE);
        if (cursor) q = q.startAfter(cursor);
        const page = await q.get();
        let last: string | null = cursor;
        for (const d of page.docs) {
          await run.history(d.id, String(d.data().hubspotId));
          last = d.id;
          if (timeUp()) break;
        }
        const finished = page.size < HISTORY_PAGE && last === (page.docs.at(-1)?.id ?? cursor);
        await checkpoint(finished ? null : last);
      } else {
        closedStages ??= new Set(await client.listDealPipelines());
        const stages = closedStages;
        let q = ref.collection("domains").orderBy(FieldPath.documentId()).limit(FLAGS_PAGE);
        if (cursor) q = q.startAfter(cursor);
        const page = await q.get();
        for (let i = 0; i < page.docs.length; i += FLAGS_PARALLEL) {
          await Promise.all(
            page.docs.slice(i, i + FLAGS_PARALLEL).map((d) => run.flags(d.id, d.data().deals === true, stages)),
          );
        }
        if (page.size === FLAGS_PAGE) {
          await checkpoint(page.docs.at(-1)!.id);
        } else {
          await finish(ref, mode, runAt, counts, s);
          return { status: "done", counts };
        }
      }
      if (timeUp()) {
        await enqueue({ importId });
        return { status: "continued", counts };
      }
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    logger.error("hubspot import failed", { importId, mode, phase, message });
    await ref.update({ status: "failed", error: message, counts, finishedAt: FieldValue.serverTimestamp() });
    await notifyMasters("import_failed", `Importação HubSpot falhou: ${message}`, s);
    throw e;
  }
}

async function finish(
  ref: FirebaseFirestore.DocumentReference,
  mode: Mode,
  runAt: Date,
  counts: ImportCounts,
  s: Settings,
): Promise<void> {
  await db.doc("system/hubspotSync").set({ lastSyncAt: Timestamp.fromDate(runAt) }, { merge: true });
  await ref.update({ status: "done", phase: "flags", cursor: null, counts, finishedAt: FieldValue.serverTimestamp() });
  await db.recursiveDelete(ref.collection("domains"));
  await db.recursiveDelete(ref.collection("contacts"));
  // The daily sync only notifies on failure.
  if (mode === "full") {
    await notifyMasters(
      "import_done",
      `Importação HubSpot concluída: ${counts.companies} empresas, ${counts.contacts} contatos, ${counts.deals} negócios`,
      s,
    );
  }
}

/** Creates hubspotImports/{id}; incremental imports read records changed since lastSyncAt. */
async function createImport(mode: Mode, startedBy: string, now: Date): Promise<string> {
  let since: Timestamp | null = null;
  if (mode === "incremental") {
    since = ((await db.doc("system/hubspotSync").get()).data()?.lastSyncAt as Timestamp | undefined) ?? null;
  }
  const ref = db.collection("hubspotImports").doc();
  await ref.set({
    mode,
    status: "queued",
    startedBy,
    counts: null,
    error: null,
    phase: "owners",
    cursor: null,
    since,
    createdAt: Timestamp.fromDate(now),
    startedAt: Timestamp.fromDate(now),
    heartbeatAt: Timestamp.fromDate(now),
    finishedAt: null,
  });
  return ref.id;
}

/**
 * Runs a whole import in this process, slice after slice (each slice still checkpoints).
 * Throws when the import fails.
 */
export async function runHubspotImport(
  mode: Mode,
  client: HubspotClient,
  now: Date,
  opts: SliceOptions = {},
): Promise<ImportCounts> {
  const importId = await createImport(mode, "system", now);
  const inline: Enqueue = async () => {};
  for (;;) {
    const r = await runImportSlice(importId, client, now, opts, inline);
    if (r.status !== "continued") return r.counts;
  }
}

/**
 * Marks queued or running imports whose heartbeat is older than 35 min as failed (the task was
 * killed by its timeout) and notifies the masters. Returns true when a live import remains.
 */
export async function failStaleImports(now: Date): Promise<boolean> {
  const open = await db.collection("hubspotImports").where("status", "in", ["queued", "running"]).get();
  let busy = false;
  let s: Settings | null = null;
  for (const d of open.docs) {
    const data = d.data();
    const beat = ((data.heartbeatAt ?? data.startedAt) as Timestamp | undefined)?.toMillis() ?? 0;
    if (now.getTime() - beat > STALE_MS) {
      await d.ref.update({ status: "failed", error: "tempo esgotado", finishedAt: Timestamp.fromDate(now) });
      s ??= await getSettings();
      await notifyMasters("import_failed", "Importação HubSpot falhou: tempo esgotado", s);
    } else {
      busy = true;
    }
  }
  return busy;
}

/**
 * Scheduled entry point: does nothing unless settings.hubspotSyncEnabled or while an import
 * runs. Runs the first slice here; a long sync continues in runHubspotImportTask. Returns the
 * counts when it finished in this run, otherwise null.
 */
export async function hubspotDailySyncImpl(
  client: HubspotClient,
  now: Date,
  opts: SliceOptions = {},
  enqueue: Enqueue = defaultEnqueue,
): Promise<ImportCounts | null> {
  if (!(await getSettings()).hubspotSyncEnabled) return null;
  if (await failStaleImports(now)) return null;
  const importId = await createImport("incremental", "system", now);
  const r = await runImportSlice(importId, client, now, opts, enqueue);
  return r.status === "done" ? r.counts : null;
}

export async function startHubspotImportImpl(
  email: string,
  enqueue: Enqueue = defaultEnqueue,
  now: Date = new Date(),
): Promise<{ importId: string }> {
  if (await failStaleImports(now)) throw new HttpsError("failed-precondition", "Já existe uma importação em andamento");
  const importId = await createImport("full", email, now);
  await enqueue({ importId });
  return { importId };
}

/** Runs one slice of a queued or resumed import; the outcome is recorded on hubspotImports/{id}. No retries. */
export async function processHubspotImportTask(
  importId: string,
  client: HubspotClient,
  now: Date,
  opts: SliceOptions = {},
  enqueue: Enqueue = defaultEnqueue,
): Promise<void> {
  try {
    await runImportSlice(importId, client, now, opts, enqueue);
  } catch {
    // Already recorded as failed and notified by runImportSlice.
  }
}

export const startHubspotImport = onCall({ region: REGION }, async (req) => {
  const { email } = await requireMaster(req);
  return startHubspotImportImpl(email);
});

export const runHubspotImportTask = onTaskDispatched(
  {
    region: REGION,
    secrets: [HUBSPOT_TOKEN],
    timeoutSeconds: 1800,
    retryConfig: { maxAttempts: 1 },
    rateLimits: { maxConcurrentDispatches: 1 },
  },
  async (req) => {
    const { importId } = req.data as { importId: string };
    await processHubspotImportTask(importId, createHubspotClient(HUBSPOT_TOKEN.value()), new Date());
  },
);

export const hubspotDailySync = onSchedule(
  { schedule: "0 3 * * *", timeZone: "America/Sao_Paulo", region: REGION, secrets: [HUBSPOT_TOKEN], timeoutSeconds: 1800 },
  async () => {
    await hubspotDailySyncImpl(createHubspotClient(HUBSPOT_TOKEN.value()), new Date());
  },
);
