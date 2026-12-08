import { Timestamp, type Transaction } from "firebase-admin/firestore";
import type { SdrTask } from "@crm/shared";
import { db } from "./firestore";

/** One task per enrollment step: sdrTasks/{enrollmentId}_{stepIndex} (redeliveries never duplicate it). */
export const sdrTaskRef = (enrollmentId: string, stepIndex: number) =>
  db.doc(`sdrTasks/${enrollmentId}_${stepIndex}`);

/** Queues the creation of an open SdrTask on `tx` (call after all reads; fails if it exists). */
export function createSdrTask(
  tx: Transaction,
  input: Omit<SdrTask, "dueAt" | "status" | "note" | "doneAt"> & { dueAt: Date },
): void {
  const task: SdrTask = {
    ...input,
    dueAt: Timestamp.fromDate(input.dueAt),
    status: "open",
    note: null,
    doneAt: null,
  };
  tx.create(sdrTaskRef(input.enrollmentId, input.stepIndex), task);
}
