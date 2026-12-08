import { Timestamp } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { REGION } from "../config";
import { db } from "../services/firestore";

/** Cloud Tasks queue of the cadence step runner (the handler is registered by Task 9). */
export const STEP_QUEUE = "runCadenceStep";
const QUEUE_PATH = `locations/${REGION}/functions/${STEP_QUEUE}`;

export type StepPayload = { enrollmentId: string; stepIndex: number; attempt: number };
export type StepEnqueue = (payload: StepPayload, opts: { scheduleTime: Date }) => Promise<void>;

const cloudTasksEnqueue: StepEnqueue = async (payload, opts) => {
  await getFunctions().taskQueue(QUEUE_PATH).enqueue(payload, opts);
};

let defaultEnqueue: StepEnqueue = cloudTasksEnqueue;

/** Replaces the module-wide enqueue (tests capture calls without Cloud Tasks). */
export function setStepEnqueue(fn: StepEnqueue | null): void {
  defaultEnqueue = fn ?? cloudTasksEnqueue;
}

/** Schedules `stepIndex` of the enrollment at `at` and records it in enrollment.nextRunAt. */
export async function enqueueStep(
  enrollmentId: string,
  stepIndex: number,
  at: Date,
  attempt = 0,
  deps?: { enqueue?: StepEnqueue },
): Promise<void> {
  const enqueue = deps?.enqueue ?? defaultEnqueue;
  await enqueue({ enrollmentId, stepIndex, attempt }, { scheduleTime: at });
  // Guarded: a pause/stop/advance that committed meanwhile must keep nextRunAt as it set it.
  const ref = db.doc(`enrollments/${enrollmentId}`);
  await db.runTransaction(async (tx) => {
    const e = (await tx.get(ref)).data();
    if (e?.status === "active" && e.stepIndex === stepIndex) tx.update(ref, { nextRunAt: Timestamp.fromDate(at) });
  });
}
