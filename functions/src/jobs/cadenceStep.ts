import { Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import {
  dncKeys,
  type CadenceStep,
  type CadenceVersion,
  type Contact,
  type Enrollment,
  type Interaction,
  type SentMessage,
  type UnipileAccount,
} from "@crm/shared";
import { REGION, UNIPILE_API_KEY, UNIPILE_DSN } from "../config";
import { addBusinessDays, nextBusinessMoment } from "../domain/businessTime";
import { emailNumber } from "../domain/interactionText";
import { renderTemplate, type TemplateVars } from "../domain/template";
import { createUnipileClient, type UnipileClient } from "../integrations/unipile";
import { accountForOwner } from "../services/accounts";
import { pauseEnrollment, stopEnrollment } from "../services/enrollment";
import { db, getSettings } from "../services/firestore";
import { recordInteraction } from "../services/interactions";
import { createSdrTask } from "../services/sdrTasks";
import { runStepAction, type ActionOutcome, type SentInfo } from "../services/stepActions";
import { enqueueStep, type StepPayload } from "./stepQueue";

export type StepResult = "sent" | "skipped" | "rescheduled" | "waiting" | "manual" | "noop";

const SYSTEM_ACTOR = "system";
/** A 'running' claim younger than this may still be sending: never touched. */
export const STALE_RUN_MS = 10 * 60_000;
/** Failed sends of one step, across Cloud Tasks retries and reschedules, before it is skipped. */
const MAX_SEND_FAILURES = 3;
const FAILED_REASON = "Etapa não executada: falha no envio após 3 tentativas";
const ABANDONED_REASON = "Etapa interrompida durante o envio; não reenviada para evitar duplicidade";

const ACCOUNT_KIND: Record<CadenceStep["channel"], "email" | "linkedin" | null> = {
  email: "email",
  linkedin_invite: "linkedin",
  linkedin_message: "linkedin",
  linkedin_comment: "linkedin",
  call: null,
  task: null,
};
const INTERACTION_CHANNEL: Record<CadenceStep["channel"], Interaction["channel"]> = {
  email: "email",
  linkedin_invite: "linkedin",
  linkedin_message: "linkedin",
  linkedin_comment: "linkedin",
  call: "phone",
  task: "system",
};

const enrollmentRef = (id: string) => db.doc(`enrollments/${id}`);
const runRef = (id: string, stepIndex: number) => db.doc(`stepRuns/${id}_${stepIndex}`);

async function loadSteps(e: Enrollment): Promise<CadenceStep[]> {
  const snap = await db.doc(`cadences/${e.cadenceId}/versions/${e.version}`).get();
  return (snap.data() as CadenceVersion | undefined)?.steps ?? [];
}

/**
 * Moves an active (or paused) enrollment to the step after the current one, scheduled at
 * addBusinessDays(now, next.delayBusinessDays), or completes it ('concluida') after the last.
 * With `fromStepIndex` it only acts while the enrollment is still on that step, so redeliveries
 * never advance twice. The next task is enqueued before the move is committed: a crash in
 * between leaves a harmless stale task, never an enrollment without a queued step.
 */
export async function advanceEnrollment(
  enrollmentId: string,
  now: Date,
  fromStepIndex?: number,
): Promise<"scheduled" | "completed" | "noop"> {
  const settings = await getSettings();
  const snap = await enrollmentRef(enrollmentId).get();
  const e = snap.data() as Enrollment | undefined;
  if (!e || (e.status !== "active" && e.status !== "paused")) return "noop";
  if (fromStepIndex !== undefined && e.stepIndex !== fromStepIndex) return "noop";
  const steps = await loadSteps(e);
  const nextIndex = e.stepIndex + 1;
  if (nextIndex >= steps.length) {
    await stopEnrollment(enrollmentId, "concluida", SYSTEM_ACTOR, now);
    return "completed";
  }
  const at = addBusinessDays(now, steps[nextIndex].delayBusinessDays, settings);
  const preEnqueued = e.status === "active";
  if (preEnqueued) await enqueueStep(enrollmentId, nextIndex, at);
  const movedTo = await db.runTransaction(async (tx) => {
    const cur = (await tx.get(enrollmentRef(enrollmentId))).data() as Enrollment | undefined;
    if (!cur || (cur.status !== "active" && cur.status !== "paused") || cur.stepIndex !== e.stepIndex) return null;
    tx.update(enrollmentRef(enrollmentId), {
      stepIndex: nextIndex,
      nextRunAt: cur.status === "active" ? Timestamp.fromDate(at) : null,
      updatedAt: Timestamp.fromDate(now),
    });
    return cur.status;
  });
  if (!movedTo) return "noop";
  if (movedTo === "active" && !preEnqueued) await enqueueStep(enrollmentId, nextIndex, at); // resumed meanwhile
  return "scheduled";
}

type Claim =
  | { state: "claimed"; failures: number }
  | { state: "gone" } // enrollment no longer on this step
  | { state: "done"; outcome: string | undefined }
  | { state: "busy"; until: Date }
  | { state: "abandoned" };

/**
 * Atomic claim of stepRuns/{enrollmentId}_{stepIndex} ('running' -> 'done'). A 'running' run
 * older than 10 minutes crashed mid-send: e-mail is retaken (the Idempotency-Key dedupes it at
 * Unipile), other channels are abandoned rather than risk a duplicate invite or message.
 * A 'released' run (an earlier attempt failed) is claimed again, keeping its failure count.
 */
async function claimStep(id: string, stepIndex: number, channel: CadenceStep["channel"], now: Date): Promise<Claim> {
  return db.runTransaction(async (tx) => {
    const [eSnap, runSnap] = await Promise.all([tx.get(enrollmentRef(id)), tx.get(runRef(id, stepIndex))]);
    const e = eSnap.data() as Enrollment | undefined;
    if (!e || e.status !== "active" || e.stepIndex !== stepIndex) return { state: "gone" };
    const startedAt = Timestamp.fromDate(now);
    if (!runSnap.exists) {
      tx.create(runRef(id, stepIndex), { enrollmentId: id, stepIndex, channel, state: "running", startedAt, failures: 0 });
      return { state: "claimed", failures: 0 };
    }
    const run = runSnap.data()!;
    const failures = (run.failures as number | undefined) ?? 0;
    if (run.state === "done") return { state: "done", outcome: run.outcome as string | undefined };
    if (run.state === "released") {
      tx.update(runRef(id, stepIndex), { state: "running", startedAt });
      return { state: "claimed", failures };
    }
    const since = (run.startedAt as Timestamp).toMillis();
    if (now.getTime() - since < STALE_RUN_MS) return { state: "busy", until: new Date(since + STALE_RUN_MS) };
    if (channel !== "email") return { state: "abandoned" };
    tx.update(runRef(id, stepIndex), { startedAt });
    return { state: "claimed", failures };
  });
}

/**
 * Lets the next delivery claim the step. Without failures the run is deleted (the step stays
 * unmarked); with failures it is kept as 'released' so the count survives reschedules.
 */
async function releaseClaim(id: string, stepIndex: number, failures: number): Promise<void> {
  if (failures === 0) await runRef(id, stepIndex).delete();
  else await runRef(id, stepIndex).update({ state: "released", failures });
}

type Ctx = {
  id: string;
  stepIndex: number;
  e: Enrollment;
  owner: string;
  steps: CadenceStep[];
  step: CadenceStep;
  now: Date;
};

const interactionBase = (c: Ctx) => ({
  at: c.now,
  channel: INTERACTION_CHANNEL[c.step.channel],
  contactId: c.e.contactId,
  companyDomain: c.e.companyDomain,
  ownerEmail: c.owner,
  enrollmentId: c.id,
});

/** Marks the run done with the interaction (and SentMessage) in one transaction; false if already done. */
async function finishRun(
  c: Ctx,
  outcome: "sent" | "skipped" | "manual",
  write: (tx: FirebaseFirestore.Transaction) => Promise<void>,
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const run = await tx.get(runRef(c.id, c.stepIndex));
    if (run.data()?.state === "done") return false;
    await write(tx);
    tx.set(
      runRef(c.id, c.stepIndex),
      { state: "done", outcome, finishedAt: Timestamp.fromDate(c.now) },
      { merge: true },
    );
    return true;
  });
}

async function finishSent(
  c: Ctx,
  account: UnipileAccount,
  interaction: Interaction["kind"],
  info: SentInfo,
): Promise<void> {
  await finishRun(c, "sent", async (tx) => {
    const sent: SentMessage = {
      channel: c.step.channel,
      accountId: account.accountId,
      ownerEmail: c.owner,
      contactId: c.e.contactId,
      enrollmentId: c.id,
      stepIndex: c.stepIndex,
      providerMessageId: info.providerMessageId,
      trackingId: info.trackingId,
      chatId: info.chatId,
      subject: info.subject,
      sentAt: Timestamp.fromDate(c.now),
    };
    tx.set(db.doc(`sentMessages/${c.id}_${c.stepIndex}`), sent);
    await recordInteraction(
      {
        ...interactionBase(c),
        kind: interaction,
        details: { cadenceName: c.e.cadenceName, emailNumber: emailNumber(c.steps, c.stepIndex) },
      },
      tx,
    );
  });
  await advanceEnrollment(c.id, c.now, c.stepIndex);
}

async function finishSkipped(c: Ctx, reason: string): Promise<void> {
  await finishRun(c, "skipped", async (tx) => {
    await recordInteraction({ ...interactionBase(c), kind: "step_skipped", details: { reason } }, tx);
  });
  await advanceEnrollment(c.id, c.now, c.stepIndex);
}

async function isManualTaskClosed(id: string, stepIndex: number): Promise<boolean> {
  const t = (await db.doc(`sdrTasks/${id}_${stepIndex}`).get()).data();
  return !!t && t.status !== "open";
}

export async function isBlocked(contact: Contact): Promise<boolean> {
  if (contact.status === "desqualificado" || contact.cadenceBlocked) return true;
  const keys = dncKeys({ email: contact.email, linkedinSlug: contact.linkedinSlug });
  const snaps = await Promise.all(keys.map((k) => db.doc(`doNotContact/${k}`).get()));
  return snaps.some((s) => s.exists);
}

async function templateVars(contact: Contact, owner: string): Promise<TemplateVars> {
  const [company, user] = await Promise.all([
    db.doc(`companies/${contact.companyDomain}`).get(),
    db.doc(`users/${owner}`).get(),
  ]);
  const first = contact.firstName ?? "";
  return {
    primeiro_nome: first,
    nome: `${first} ${contact.lastName ?? ""}`.trim(),
    empresa: (company.data()?.name as string | undefined) || contact.companyDomain,
    cargo: contact.title ?? "",
    sdr_nome: (user.data()?.name as string | undefined) ?? "",
  };
}

export type ExecuteOptions = {
  /** Last Cloud Tasks attempt: a failing send is skipped (step_skipped) instead of rethrown. */
  finalAttempt?: boolean;
  rnd?: () => number;
};

/**
 * Runs one cadence step. Safe against redelivery: acts only while the enrollment is active on
 * `payload.stepIndex`, and every send goes through the stepRuns claim.
 */
export async function executeStep(
  payload: StepPayload,
  unipile: UnipileClient,
  now: Date,
  opts: ExecuteOptions = {},
): Promise<StepResult> {
  const { enrollmentId: id, stepIndex } = payload;
  const attempt = payload.attempt ?? 0;
  const settings = await getSettings();

  // 1. enrollment, contact, version and step
  const e = (await enrollmentRef(id).get()).data() as Enrollment | undefined;
  if (!e || e.status !== "active" || e.stepIndex !== stepIndex) return "noop";
  const [contactSnap, steps] = await Promise.all([db.doc(`contacts/${e.contactId}`).get(), loadSteps(e)]);
  const contact = contactSnap.data() as Contact | undefined;
  const step = steps[stepIndex];
  if (!contact || !step) {
    logger.error("executeStep: missing contact or step", { enrollmentId: id, stepIndex });
    return "noop";
  }

  // 2. revalidated at every send
  if (await isBlocked(contact)) {
    await stopEnrollment(id, "nao_contatar", SYSTEM_ACTOR, now);
    return "noop";
  }

  // 3. business hours (before any quota is reserved)
  const open = nextBusinessMoment(now, settings);
  if (open.getTime() !== now.getTime()) {
    await enqueueStep(id, stepIndex, open, attempt);
    return "rescheduled";
  }

  // 4. the owner's account for the channel
  const owner = e.ownerEmail;
  if (!owner) {
    await pauseEnrollment(id, "sem_dono", SYSTEM_ACTOR, now);
    return "waiting";
  }
  const accountKind = ACCOUNT_KIND[step.channel];
  let account: UnipileAccount | null = null;
  if (accountKind) {
    account = await accountForOwner(owner, accountKind);
    if (!account) {
      await pauseEnrollment(id, "conta_desconectada", SYSTEM_ACTOR, now);
      return "waiting";
    }
  }
  const vars = await templateVars(contact, owner);
  const c: Ctx = { id, stepIndex, e, owner, steps, step, now };

  // 5. idempotency claim
  const claim = await claimStep(id, stepIndex, step.channel, now);
  switch (claim.state) {
    case "gone":
      return "noop";
    case "done":
      // Finishes an advance lost after a crash (noop if it happened); manual steps wait for the SDR.
      // A manual step whose task was already closed lost its advance in a crash: finish it too.
      if (claim.outcome !== "manual" || (await isManualTaskClosed(id, stepIndex))) {
        await advanceEnrollment(id, now, stepIndex);
      }
      return "noop";
    case "busy":
      await enqueueStep(id, stepIndex, nextBusinessMoment(claim.until, settings), attempt);
      return "rescheduled";
    case "abandoned":
      logger.warn("executeStep: stale running claim abandoned", { enrollmentId: id, stepIndex });
      await finishSkipped(c, ABANDONED_REASON);
      return "skipped";
    case "claimed":
      break;
  }

  // 6. call / task: an SdrTask; the cadence advances when the SDR completes or skips it
  if (!account) {
    const kind = step.channel === "call" ? "call" : "task";
    await finishRun(c, "manual", async (tx) => {
      createSdrTask(tx, {
        ownerEmail: owner,
        contactId: e.contactId,
        companyDomain: e.companyDomain,
        enrollmentId: id,
        stepIndex,
        kind,
        instructions: renderTemplate(step.body, vars),
        dueAt: now,
      });
      await recordInteraction(
        { ...interactionBase(c), kind: "call_task_created", details: { taskKind: kind } },
        tx,
      );
    });
    return "manual";
  }

  let outcome: ActionOutcome;
  try {
    outcome = await runStepAction({
      enrollmentId: id,
      stepIndex,
      step,
      contactId: e.contactId,
      contact,
      account,
      unipile,
      vars,
      settings,
      now,
      rnd: opts.rnd,
      relationship: e.linkedinRelationship,
    });
  } catch (err) {
    // Counted on the run, so reschedules (spacing, quota, hours) never reset it.
    const failures = claim.failures + 1;
    if (!opts.finalAttempt && failures < MAX_SEND_FAILURES) {
      await releaseClaim(id, stepIndex, failures); // the Cloud Tasks retry must be able to claim again
      throw err;
    }
    logger.error("executeStep: send failed on the last attempt; step skipped", {
      enrollmentId: id,
      stepIndex,
      failures,
      message: (err as Error)?.message,
    });
    outcome = { kind: "skipped", reason: FAILED_REASON };
  }

  // 7. quota / rate limit / waiting for the connection: same step later, claim released
  if (outcome.kind === "retry") {
    await releaseClaim(id, stepIndex, claim.failures);
    await enqueueStep(id, stepIndex, outcome.at, Math.max(attempt, claim.failures));
    return outcome.result;
  }
  // 8. record and advance
  if (outcome.kind === "skipped") {
    await finishSkipped(c, outcome.reason);
    return "skipped";
  }
  await finishSent(c, account, outcome.interaction, outcome.info);
  return "sent";
}

export const runCadenceStep = onTaskDispatched(
  {
    region: REGION,
    secrets: [UNIPILE_DSN, UNIPILE_API_KEY],
    timeoutSeconds: 120,
    // The backoff outlasts the 2-8 min spacing the failed send reserved, so a retry is not
    // refused by it; the failure count on stepRuns caps the attempts in any case.
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 600 },
  },
  async (req) => {
    const d = req.data as Partial<StepPayload> | undefined;
    if (typeof d?.enrollmentId !== "string" || !d.enrollmentId || !Number.isInteger(d.stepIndex)) {
      logger.error("runCadenceStep: invalid payload; dropped", { data: req.data });
      return;
    }
    const payload: StepPayload = {
      enrollmentId: d.enrollmentId,
      stepIndex: d.stepIndex as number,
      attempt: Number.isInteger(d.attempt) ? (d.attempt as number) : 0,
    };
    await executeStep(payload, createUnipileClient(UNIPILE_DSN.value(), UNIPILE_API_KEY.value()), new Date(), {
      finalAttempt: (req.retryCount ?? 0) >= 2, // maxAttempts: 3
    });
  },
);
