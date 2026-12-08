import { Timestamp, type DocumentSnapshot, type Query } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { onSchedule } from "firebase-functions/v2/scheduler";
import type { Contact, Enrollment, ReplyAlert, SdrTask } from "@crm/shared";
import { REGION } from "../config";
import { addBusinessDays, localDateKeys, nextBusinessMoment } from "../domain/businessTime";
import { resumeEnrollment } from "../services/enrollment";
import { db, getSettings } from "../services/firestore";
import { STALE_RUN_MS } from "./cadenceStep";
import { enqueueStep } from "./stepQueue";

const PAGE = 200;
/** Documents read per pass of one part of the tick (pages of PAGE, walked with a cursor). */
const MAX_DOCS = 1000;
/** A 'released' claim this old (nothing retried it) lost its Cloud Tasks retry. */
const RELEASED_STALE_MS = 30 * 60_000;
/** An alert claimed by an answer/reclassify this long ago was abandoned by a crash. */
const CLAIM_STALE_MS = 15 * 60_000;
const SYSTEM = "sistema"; // same actor string as accounts.ts

const isAlreadyExists = (e: unknown) => (e as { code?: unknown }).code === 6;

/** Walks a query page by page with a cursor, so docs a caller skips never fill every page. */
async function* pagesOf(q: Query, page: number, max: number): AsyncGenerator<DocumentSnapshot[]> {
  let last: DocumentSnapshot | undefined;
  let seen = 0;
  while (seen < max) {
    const snap = await (last ? q.startAfter(last) : q).limit(Math.min(page, max - seen)).get();
    if (snap.empty) return;
    yield snap.docs;
    seen += snap.size;
    last = snap.docs[snap.docs.length - 1];
    if (snap.size < page) return;
  }
}

/** (a) Pending alerts past their deadline: escalated once, with one notification per master. */
export async function escalateAlerts(now: Date, page = PAGE): Promise<number> {
  const s = await getSettings();
  const q = db
    .collection("replyAlerts")
    .where("status", "==", "pending")
    .where("escalatedAt", "==", null)
    .where("deadlineAt", "<=", Timestamp.fromDate(now));
  let escalated = 0;
  for await (const docs of pagesOf(q, page, MAX_DOCS)) {
    for (const d of docs) {
      try {
        const done = await db.runTransaction(async (tx) => {
          const a = (await tx.get(d.ref)).data() as ReplyAlert | undefined;
          // Re-checked inside the transaction: an overlapping tick or a handled alert is skipped.
          if (!a || a.status !== "pending" || a.escalatedAt) return false;
          const c = (await tx.get(db.doc(`contacts/${a.contactId || "-"}`))).data() as Contact | undefined;
          const who = c ? `${c.firstName} ${c.lastName}`.trim() : "um contato";
          tx.update(d.ref, { escalatedAt: Timestamp.fromDate(now) });
          for (const master of new Set(s.masterEmails.map((m) => m.toLowerCase()))) {
            tx.create(db.doc(`notifications/reply_escalated_${d.id}_${master}`), {
              to: master,
              kind: "reply_escalated",
              message: `Resposta de ${who} sem retorno há ${s.replyEscalationBusinessHours} horas úteis`,
              read: false,
              createdAt: Timestamp.fromDate(now),
            });
          }
          return true;
        });
        if (done) escalated++;
      } catch (err) {
        logger.warn("alert escalation failed", { alertId: d.id, error: (err as Error).message });
      }
    }
  }
  return escalated;
}

/** Alerts left in answering/reclassifying by a crash go back to pending (the SDR can act again). */
export async function releaseStuckAlerts(now: Date): Promise<number> {
  const snap = await db
    .collection("replyAlerts")
    .where("status", "in", ["answering", "reclassifying"])
    .where("claimedAt", "<=", Timestamp.fromMillis(now.getTime() - CLAIM_STALE_MS))
    .limit(PAGE)
    .get();
  let released = 0;
  for (const d of snap.docs) {
    const was = await db.runTransaction(async (tx) => {
      const a = (await tx.get(d.ref)).data();
      const claimedAt = a?.claimedAt as Timestamp | undefined;
      if (!a || (a.status !== "answering" && a.status !== "reclassifying")) return null;
      if (!claimedAt || claimedAt.toMillis() > now.getTime() - CLAIM_STALE_MS) return null;
      tx.update(d.ref, { status: "pending" });
      return a.status as string;
    });
    if (was) {
      released++;
      logger.warn("reply alert claim abandoned; returned to pending", { alertId: d.id, was });
    }
  }
  return released;
}

/** (b) Out-of-office pauses whose return date arrived go back to active, step rescheduled. */
export async function resumeAbsences(now: Date): Promise<number> {
  const snap = await db
    .collection("enrollments")
    .where("status", "==", "paused")
    .where("pauseReason", "==", "ausencia")
    .where("resumeAt", "<=", Timestamp.fromDate(now))
    .limit(PAGE)
    .get();
  let resumed = 0;
  for (const d of snap.docs) {
    try {
      await resumeEnrollment(d.id, SYSTEM, now);
      resumed++;
    } catch (err) {
      logger.warn("absence resume failed", { enrollmentId: d.id, error: (err as Error).message });
    }
  }
  return resumed;
}

/** (c) One notification per SDR per day for manual tasks open over a business day. */
export async function notifyOverdueTasks(now: Date, page = PAGE): Promise<number> {
  const s = await getSettings();
  if (nextBusinessMoment(now, s).getTime() !== now.getTime()) return 0; // only inside business hours
  // Coarse cut in the query (dueAt older than 24h); the exact business-day rule is applied below.
  const q = db
    .collection("sdrTasks")
    .where("status", "==", "open")
    .where("dueAt", "<=", Timestamp.fromMillis(now.getTime() - 86_400_000));
  const perOwner = new Map<string, number>();
  let seen = 0;
  for await (const docs of pagesOf(q, page, 5000)) {
    seen += docs.length;
    for (const d of docs) {
      const t = d.data() as SdrTask;
      if (addBusinessDays(t.dueAt.toDate(), 1, s).getTime() > now.getTime()) continue;
      perOwner.set(t.ownerEmail, (perOwner.get(t.ownerEmail) ?? 0) + 1);
    }
  }
  if (seen >= 5000) logger.warn("overdue task scan hit its cap; counts may be low", { seen });
  const day = localDateKeys(now, s.timezone).dayKey;
  let sent = 0;
  for (const [owner, n] of perOwner) {
    try {
      await db.doc(`notifications/tasks_overdue_${owner}_${day}`).create({
        to: owner,
        kind: "tasks_overdue",
        message: n === 1 ? "Você tem 1 tarefa manual atrasada" : `Você tem ${n} tarefas manuais atrasadas`,
        read: false,
        createdAt: Timestamp.fromDate(now),
      });
      sent++;
    } catch (err) {
      if (!isAlreadyExists(err)) throw err; // already notified today
    }
  }
  return sent;
}

/** A manual step whose SdrTask was completed or skipped, but whose advance was lost (crash). */
async function manualTaskClosed(enrollmentId: string, stepIndex: number): Promise<boolean> {
  const t = (await db.doc(`sdrTasks/${enrollmentId}_${stepIndex}`).get()).data();
  return !!t && t.status !== "open";
}

/**
 * Sweeper: active enrollments overdue by 30 min with no live claim on their current step lost the
 * queued task (or failed before the claim). The step goes back to the queue at the next business
 * moment; enqueueStep moves nextRunAt, so the next tick does not pick the enrollment up again.
 * Live claims left alone: 'running' younger than the executor's 10-minute stale rule, 'released'
 * younger than 30 minutes, and 'done' manual steps whose task is still open (waiting for the SDR; a closed task means a lost advance, re-enqueued). Re-enqueued: no run, a
 * stale 'running' (the executor retakes an e-mail or abandons another channel without resending),
 * a stale 'released', or a 'done' send whose advance was lost (the runner finishes it). The query
 * is walked with a cursor, so skipped enrollments never keep a lost one out of reach.
 */
export async function sweepLostSteps(now: Date, o: { page?: number; max?: number } = {}): Promise<number> {
  const s = await getSettings();
  const q = db
    .collection("enrollments")
    .where("status", "==", "active")
    .where("nextRunAt", "<=", Timestamp.fromMillis(now.getTime() - 30 * 60_000));
  let requeued = 0;
  for await (const docs of pagesOf(q, o.page ?? PAGE, o.max ?? MAX_DOCS)) {
    for (const d of docs) {
      const e = d.data() as Enrollment;
      const run = (await db.doc(`stepRuns/${d.id}_${e.stepIndex}`).get()).data();
      if (run) {
        const startedAt = run.startedAt instanceof Timestamp ? run.startedAt.toMillis() : 0;
        const age = now.getTime() - startedAt;
        const lost =
          (run.state === "running" && age >= STALE_RUN_MS) ||
          (run.state === "released" && age >= RELEASED_STALE_MS) ||
          (run.state === "done" && (run.outcome !== "manual" || (await manualTaskClosed(d.id, e.stepIndex))));
        if (!lost) continue;
      }
      try {
        await enqueueStep(d.id, e.stepIndex, nextBusinessMoment(now, s));
        requeued++;
      } catch (err) {
        logger.warn("sweeper enqueue failed", { enrollmentId: d.id, error: (err as Error).message });
      }
    }
  }
  return requeued;
}

export async function engineTickImpl(now: Date = new Date()) {
  const guarded = async (name: string, fn: () => Promise<number>): Promise<number> => {
    try {
      return await fn();
    } catch (err) {
      logger.error(`engineTick ${name} failed`, { error: (err as Error).message });
      return 0;
    }
  };
  return {
    unstuck: await guarded("unstuck", () => releaseStuckAlerts(now)),
    escalated: await guarded("escalate", () => escalateAlerts(now)),
    resumed: await guarded("resume", () => resumeAbsences(now)),
    overdueNotified: await guarded("overdue", () => notifyOverdueTasks(now)),
    requeued: await guarded("sweep", () => sweepLostSteps(now)),
  };
}

export const engineTick = onSchedule(
  { schedule: "every 15 minutes", timeZone: "America/Sao_Paulo", region: REGION, timeoutSeconds: 300 },
  async () => {
    await engineTickImpl(new Date());
  },
);
