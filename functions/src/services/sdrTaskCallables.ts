import { Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import type { Role, SdrTask } from "@crm/shared";
import { requireUser } from "../auth/roles";
import { REGION } from "../config";
import { advanceEnrollment } from "../jobs/cadenceStep";
import { db } from "./firestore";

type Actor = { email: string; role: Role };

const ALREADY_DONE = "Esta tarefa já foi concluída";
const CANCELLED = "Esta tarefa foi cancelada porque a cadência foi encerrada";
const bad = (msg: string) => new HttpsError("invalid-argument", msg);

/**
 * Completes ('done') or skips an open SdrTask. Only its owner or the master. The status check and
 * the write are one transaction (one winner); a completed call also leaves its note in the
 * contact's history. Then the enrollment moves past the manual step through advanceEnrollment
 * (guarded by the task's stepIndex): the next step is scheduled by its delay, or the cadence ends.
 * The step's run stays 'done'/'manual', which neither the executor nor the sweeper acts on. If
 * scheduling fails the task is reopened, so the SDR can retry instead of leaving the cadence stuck.
 */
export async function completeSdrTaskImpl(
  actor: Actor,
  input: { taskId?: unknown; note?: unknown; outcome?: unknown },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  const taskId = input?.taskId;
  if (typeof taskId !== "string" || !taskId) throw bad("taskId obrigatório");
  const outcome = input?.outcome;
  if (outcome !== "done" && outcome !== "skipped") throw bad("outcome deve ser 'done' ou 'skipped'");
  const note = typeof input?.note === "string" ? input.note.trim() : "";

  const taskRef = db.doc(`sdrTasks/${taskId}`);
  const historyId = `task_${taskId}`;
  const task = await db.runTransaction(async (tx) => {
    const t = (await tx.get(taskRef)).data() as SdrTask | undefined;
    if (!t) throw new HttpsError("not-found", "Tarefa não encontrada");
    if (actor.role !== "master" && t.ownerEmail !== actor.email) {
      throw new HttpsError("permission-denied", "Só o dono da tarefa (ou o master) pode fazer isso");
    }
    if (t.status === "cancelled") throw new HttpsError("failed-precondition", CANCELLED);
    if (t.status !== "open") throw new HttpsError("failed-precondition", ALREADY_DONE);
    if (outcome === "done" && t.kind === "call" && !note) throw bad("A nota é obrigatória para ligações");
    tx.update(taskRef, { status: outcome, note: note || null, doneAt: Timestamp.fromDate(now) });
    if (outcome === "done" && t.kind === "call") {
      tx.create(db.doc(`contacts/${t.contactId}/history/${historyId}`), {
        type: "call",
        occurredAt: Timestamp.fromDate(now),
        body: note,
        hubspotId: "",
        createdBy: actor.email,
        taskId,
      });
    }
    return t;
  });

  try {
    await advanceEnrollment(task.enrollmentId, now, task.stepIndex);
  } catch (err) {
    logger.error("completeSdrTask: advance failed; task reopened", { taskId, error: (err as Error).message });
    try {
      await db.runTransaction(async (tx) => {
        const cur = (await tx.get(taskRef)).data() as SdrTask | undefined;
        if (cur?.status !== outcome) return;
        tx.update(taskRef, { status: "open", note: null, doneAt: null });
        tx.delete(db.doc(`contacts/${task.contactId}/history/${historyId}`));
      });
    } catch (reopenErr) {
      // The sweeper/executor recover a closed task whose advance was lost.
      logger.error("completeSdrTask: reopen failed", { taskId, error: (reopenErr as Error).message });
    }
    throw err;
  }
  return { ok: true };
}

export const completeSdrTask = onCall({ region: REGION }, async (req) =>
  completeSdrTaskImpl(await requireUser(req), req.data ?? {}),
);
