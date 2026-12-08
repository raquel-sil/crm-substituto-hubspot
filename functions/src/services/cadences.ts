import { FieldValue } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { sameSteps, type Cadence, type CadenceStep, type CadenceVersion, type Role } from "@crm/shared";
import { requireMaster, requireUser } from "../auth/roles";
import { REGION } from "../config";
import { validateSteps } from "../domain/template";
import { db } from "./firestore";

type Actor = { email: string; role: Role };

const bad = (msg: string) => new HttpsError("invalid-argument", msg);

function cleanName(v: unknown): string {
  const name = typeof v === "string" ? v.trim() : "";
  if (!name || name.length > 120) throw bad("Informe um nome de até 120 caracteres");
  return name;
}

function loadOwned(data: FirebaseFirestore.DocumentData | undefined, actor: Actor): Cadence {
  if (!data) throw new HttpsError("not-found", "Cadência não encontrada");
  if (actor.role !== "master" && data.createdBy !== actor.email) {
    throw new HttpsError("permission-denied", "Só quem criou a cadência (ou o master) pode alterá-la");
  }
  return data as Cadence;
}

export async function createCadenceImpl(
  actor: Actor,
  input: { name: unknown; steps: unknown },
): Promise<{ cadenceId: string }> {
  const name = cleanName(input?.name);
  const steps = validateSteps(input?.steps);
  const ref = db.collection("cadences").doc();
  const batch = db.batch();
  batch.set(ref, {
    name,
    createdBy: actor.email,
    status: "active",
    currentVersion: 1,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(ref.collection("versions").doc("1"), { version: 1, steps, createdAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return { cadenceId: ref.id };
}

/** New, different `steps` create version currentVersion + 1; enrollments keep the version they started on. */
export async function updateCadenceImpl(
  actor: Actor,
  input: { cadenceId: string; name?: unknown; steps?: unknown },
): Promise<{ version: number; newVersion: boolean }> {
  if (!input || typeof input.cadenceId !== "string" || !input.cadenceId) throw bad("cadenceId obrigatório");
  if (input.name === undefined && input.steps === undefined) throw bad("Nada para alterar");
  const name = input.name === undefined ? undefined : cleanName(input.name);
  const steps: CadenceStep[] | undefined = input.steps === undefined ? undefined : validateSteps(input.steps);
  const ref = db.doc(`cadences/${input.cadenceId}`);
  return db.runTransaction(async (tx) => {
    const cadence = loadOwned((await tx.get(ref)).data(), actor);
    if (cadence.status === "archived") {
      throw new HttpsError("failed-precondition", "Cadência arquivada não pode ser editada");
    }
    let changed = false;
    if (steps) {
      const current = (await tx.get(ref.collection("versions").doc(String(cadence.currentVersion)))).data() as
        | CadenceVersion
        | undefined;
      changed = !current || !sameSteps(current.steps, steps);
    }
    const update: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };
    if (name !== undefined) update.name = name;
    let version = cadence.currentVersion;
    if (steps && changed) {
      version += 1;
      update.currentVersion = version;
      tx.set(ref.collection("versions").doc(String(version)), {
        version,
        steps,
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    tx.update(ref, update);
    return { version, newVersion: changed };
  });
}

export async function archiveCadenceImpl(actor: Actor, input: { cadenceId: string }): Promise<void> {
  if (!input || typeof input.cadenceId !== "string" || !input.cadenceId) throw bad("cadenceId obrigatório");
  const ref = db.doc(`cadences/${input.cadenceId}`);
  const settingsRef = db.doc("config/settings");
  await db.runTransaction(async (tx) => {
    const [snap, settings] = await Promise.all([tx.get(ref), tx.get(settingsRef)]);
    loadOwned(snap.data(), actor);
    tx.update(ref, { status: "archived", updatedAt: FieldValue.serverTimestamp() });
    // An archived cadence cannot stay as the rotation default.
    if (settings.data()?.defaultCadenceId === input.cadenceId) tx.set(settingsRef, { defaultCadenceId: null }, { merge: true });
  });
}

export async function setDefaultCadenceImpl(input: { cadenceId: string | null }): Promise<void> {
  const id = input?.cadenceId;
  if (id !== null && (typeof id !== "string" || !id)) throw bad("cadenceId deve ser texto ou null");
  if (id !== null) {
    const snap = await db.doc(`cadences/${id}`).get();
    if (!snap.exists) throw new HttpsError("not-found", "Cadência não encontrada");
    if (snap.data()!.status !== "active") {
      throw new HttpsError("failed-precondition", "Cadência arquivada não pode ser a padrão");
    }
  }
  await db.doc("config/settings").set({ defaultCadenceId: id }, { merge: true });
}

const opts = { region: REGION };

export const createCadence = onCall(opts, async (req) => createCadenceImpl(await requireUser(req), req.data));
export const updateCadence = onCall(opts, async (req) => ({ ok: true, ...(await updateCadenceImpl(await requireUser(req), req.data)) }));
export const archiveCadence = onCall(opts, async (req) => {
  await archiveCadenceImpl(await requireUser(req), req.data);
  return { ok: true };
});
export const setDefaultCadence = onCall(opts, async (req) => {
  await requireMaster(req);
  await setDefaultCadenceImpl(req.data);
  return { ok: true };
});
