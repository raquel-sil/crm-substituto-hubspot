import { FieldValue, Timestamp, type DocumentReference } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { DEFAULT_SETTINGS, dncKeys, linkedinSlug, type CreditUsage, type DncEntry, type Settings } from "@crm/shared";
import { requireMaster, requireUser } from "../auth/roles";
import { REGION } from "../config";
import { emailRemaining, monthKey } from "../domain/credits";
import { countsAsActiveLead } from "../domain/ownership";
import { setCompanyOwner } from "../services/companyOwner";
import { recomputeCompanyFlags } from "../services/companyFlags";
import { db, getSettings } from "../services/firestore";

const bad = (msg: string) => new HttpsError("invalid-argument", msg);
const CHUNK = 400; // Firestore batch limit is 500 writes

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LIMIT_KEYS = Object.keys(DEFAULT_SETTINGS.limits) as (keyof Settings["limits"])[];

const ALLOWED_KEYS = new Set(Object.keys(DEFAULT_SETTINGS).filter((k) => k !== "allowedDomain"));

/** Validates a settings patch and returns the normalized document fragment. */
export async function updateSettingsImpl(patch: Partial<Settings>): Promise<void> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw bad("Patch inválido");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === "allowedDomain") throw bad("allowedDomain não pode ser alterado");
    if (!ALLOWED_KEYS.has(k)) throw bad(`Chave desconhecida: ${k}`);
    switch (k) {
      case "masterEmails": {
        if (!isStrArr(v) || v.length === 0) throw bad("masterEmails não pode ficar vazio");
        const list = v.map((e) => e.trim().toLowerCase());
        if (!list.every((e) => e.endsWith("@startrh.io") && e.length > "@startrh.io".length)) {
          throw bad("masterEmails deve conter apenas e-mails @startrh.io");
        }
        out[k] = list;
        break;
      }
      case "timezone":
        if (typeof v !== "string" || !v) throw bad("timezone inválido");
        out[k] = v;
        break;
      case "ownershipDays":
        if (!isNum(v) || v < 1) throw bad("ownershipDays deve ser >= 1");
        out[k] = v;
        break;
      case "creditWarnRatio":
        if (!isNum(v) || v <= 0 || v > 1) throw bad("creditWarnRatio deve estar em (0, 1]");
        out[k] = v;
        break;
      case "monthlyCreditCap":
      case "phoneReserve":
      case "dailyLeadTarget":
        if (!isNum(v) || v < 0) throw bad(`${k} deve ser um número >= 0`);
        out[k] = v;
        break;
      // Same limits as updateSdr.
      case "defaultRotationWeight":
        if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 10) {
          throw bad("defaultRotationWeight deve ser inteiro de 1 a 10");
        }
        out[k] = v;
        break;
      case "defaultMaxActiveLeads":
        if (!Number.isInteger(v) || (v as number) < 1) throw bad("defaultMaxActiveLeads deve ser inteiro >= 1");
        out[k] = v;
        break;
      case "creditCost": {
        const c = v as Partial<Settings["creditCost"]> | null;
        if (!c || typeof c !== "object" || !isNum(c.email) || !isNum(c.phone) || c.email < 0 || c.phone < 0) {
          throw bad("creditCost deve ter email e phone numéricos >= 0");
        }
        out[k] = { email: c.email, phone: c.phone };
        break;
      }
      case "apolloCriteria": {
        const c = v as Partial<Settings["apolloCriteria"]> | null;
        if (!c || typeof c !== "object" || !isStrArr(c.personTitles) || !isStrArr(c.employeeRanges) || !isStrArr(c.industries)) {
          throw bad("apolloCriteria deve ter personTitles, employeeRanges e industries");
        }
        out[k] = { personTitles: c.personTitles, employeeRanges: c.employeeRanges, industries: c.industries };
        break;
      }
      case "requireConnectedChannels":
      case "hubspotSyncEnabled":
        if (typeof v !== "boolean") throw bad(`${k} deve ser booleano`);
        out[k] = v;
        break;
      case "limits": {
        const l = v as Partial<Settings["limits"]> | null;
        if (!l || typeof l !== "object" || Array.isArray(l) || !LIMIT_KEYS.every((key) => isPosInt(l[key]))) {
          throw bad("limits deve ter todos os campos como inteiros >= 1");
        }
        if (l.minSpacingSeconds! > l.maxSpacingSeconds!) {
          throw bad("minSpacingSeconds não pode exceder maxSpacingSeconds");
        }
        out[k] = Object.fromEntries(LIMIT_KEYS.map((key) => [key, l[key]]));
        break;
      }
      case "businessHours": {
        const h = v as Partial<Settings["businessHours"]> | null;
        if (!h || typeof h !== "object" || typeof h.start !== "string" || typeof h.end !== "string" || !HHMM.test(h.start) || !HHMM.test(h.end)) {
          throw bad("businessHours deve ter start e end no formato HH:MM");
        }
        if (h.start >= h.end) throw bad("businessHours.start deve ser anterior a end");
        out[k] = { start: h.start, end: h.end };
        break;
      }
      case "defaultCadenceId":
        if (v !== null && (typeof v !== "string" || !v)) throw bad("defaultCadenceId deve ser texto ou null");
        out[k] = v;
        break;
      case "connectionWaitBusinessDays":
      case "oooPauseDays":
      case "oooMaxResumes":
      case "replyEscalationBusinessHours":
      case "botClickMinSeconds":
      case "unipileAccountCap":
        if (!isPosInt(v)) throw bad(`${k} deve ser inteiro >= 1`);
        out[k] = v;
        break;
      case "geminiModel":
        if (typeof v !== "string" || !v.trim()) throw bad("geminiModel inválido");
        out[k] = v.trim();
        break;
      case "hubspotDncLeadStatuses":
        if (!isStrArr(v)) throw bad("hubspotDncLeadStatuses deve ser uma lista de textos");
        out[k] = v;
        break;
    }
  }
  const current = await getSettings();
  const cap = (out.monthlyCreditCap ?? current.monthlyCreditCap) as number;
  const reserve = (out.phoneReserve ?? current.phoneReserve) as number;
  if (reserve > cap) throw bad("phoneReserve não pode exceder monthlyCreditCap");
  await db.doc("config/settings").set(out, { merge: true });
}

export interface UpdateSdrInput {
  email: string;
  active?: boolean;
  inRotation?: boolean;
  rotationWeight?: number;
  maxActiveLeads?: number;
}

export async function updateSdrImpl(input: UpdateSdrInput): Promise<void> {
  const email = typeof input?.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!email) throw bad("email obrigatório");
  const upd: Record<string, unknown> = {};
  if (input.active !== undefined) {
    if (typeof input.active !== "boolean") throw bad("active inválido");
    upd.active = input.active;
  }
  if (input.inRotation !== undefined) {
    if (typeof input.inRotation !== "boolean") throw bad("inRotation inválido");
    upd.inRotation = input.inRotation;
    // A manual choice wins over the placeholder's automatic first-login flip.
    upd.pendingFirstLogin = FieldValue.delete();
  }
  if (input.rotationWeight !== undefined) {
    const w = input.rotationWeight;
    if (!Number.isInteger(w) || w < 1 || w > 10) throw bad("rotationWeight deve ser inteiro de 1 a 10");
    upd.rotationWeight = w;
  }
  if (input.maxActiveLeads !== undefined) {
    const m = input.maxActiveLeads;
    if (!Number.isInteger(m) || m < 1) throw bad("maxActiveLeads deve ser inteiro >= 1");
    upd.maxActiveLeads = m;
  }
  const ref = db.doc(`users/${email}`);
  if (!(await ref.get()).exists) throw new HttpsError("not-found", "SDR não encontrado");
  if (Object.keys(upd).length) await ref.update(upd);
}

type WriteOp = (b: FirebaseFirestore.WriteBatch) => void;
async function commitChunks(ops: WriteOp[]): Promise<void> {
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + CHUNK)) op(batch);
    await batch.commit();
  }
}

type Deltas = Map<string | null | undefined, number>;
const addDelta = (m: Deltas, email: string | null | undefined, d: number) => m.set(email, (m.get(email) ?? 0) + d);

/**
 * Sums per-owner counter deltas into increment ops on users/{email}. Skips null or empty
 * emails and owners without a users doc (an update on a missing doc would fail the batch).
 */
async function counterOps(deltas: Deltas): Promise<WriteOp[]> {
  const entries = [...deltas].filter(
    (e): e is [string, number] => typeof e[0] === "string" && e[0] !== "" && e[1] !== 0,
  );
  if (entries.length === 0) return [];
  const snaps = await db.getAll(...entries.map(([email]) => db.doc(`users/${email}`)));
  return entries
    .filter((_, i) => snaps[i]!.exists)
    .map(([email, d]) => (b: FirebaseFirestore.WriteBatch) =>
      b.update(db.doc(`users/${email}`), { activeLeadCount: FieldValue.increment(d) }),
    );
}

export async function reassignCompanyImpl(
  input: { domain: string; newOwnerEmail: string | null },
  now: Date = new Date(),
): Promise<void> {
  const domain = typeof input?.domain === "string" ? input.domain.trim().toLowerCase() : "";
  if (!domain) throw bad("domain obrigatório");
  const newOwner = input.newOwnerEmail === null ? null : String(input.newOwnerEmail).trim().toLowerCase();
  if (newOwner === "") throw bad("newOwnerEmail inválido");

  const companyRef = db.doc(`companies/${domain}`);
  const companySnap = await companyRef.get();
  if (!companySnap.exists) throw new HttpsError("not-found", "Empresa não encontrada");

  if (newOwner !== null) {
    const u = await db.doc(`users/${newOwner}`).get();
    if (!u.exists) throw new HttpsError("not-found", "Novo responsável não encontrado");
    if (u.data()!.active !== true) throw new HttpsError("failed-precondition", "Novo responsável inativo");
  }
  await setCompanyOwner(domain, newOwner, now, newOwner === null ? "release" : "reassign");
}

export interface AddDncInput {
  email?: string;
  linkedinUrl?: string;
  reason: DncEntry["reason"];
}

export async function addDoNotContactImpl(input: AddDncInput, now: Date = new Date()): Promise<void> {
  if (!["negativa", "descadastro", "hubspot"].includes(input?.reason)) throw bad("reason inválido");
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const slug = linkedinSlug(input.linkedinUrl);
  const keys = dncKeys({ email, linkedinSlug: slug });
  if (keys.length === 0) throw bad("Informe e-mail ou LinkedIn válido");

  const createdAt = Timestamp.fromDate(now);
  const ops: WriteOp[] = keys.map((key) => (b) =>
    b.set(db.doc(`doNotContact/${key}`), { key, reason: input.reason, createdAt }),
  );

  const matches = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  if (email) {
    for (const d of (await db.collection("contacts").where("email", "==", email).get()).docs) matches.set(d.id, d);
  }
  if (slug) {
    for (const d of (await db.collection("contacts").where("linkedinSlug", "==", slug).get()).docs) matches.set(d.id, d);
  }
  const deltas: Deltas = new Map();
  const domains = new Set<string>();
  for (const d of matches.values()) {
    const data = d.data();
    if (data.companyDomain) domains.add(data.companyDomain);
  }
  const companyOwner = new Map<string, string | null>();
  if (domains.size) {
    const snaps = await db.getAll(...[...domains].map((dm) => db.doc(`companies/${dm}`)));
    for (const sn of snaps) companyOwner.set(sn.id, sn.exists ? ((sn.data()!.ownerEmail as string | null) ?? null) : null);
  }
  for (const d of matches.values()) {
    const data = d.data();
    // Previously counted contacts leave the owner's active lead count.
    if (countsAsActiveLead(data) && data.ownerEmail && companyOwner.get(data.companyDomain) === data.ownerEmail) {
      addDelta(deltas, data.ownerEmail, -1);
    }
    const ref: DocumentReference = d.ref;
    ops.push((b) => b.update(ref, { cadenceBlocked: "nao_contatar", status: "desqualificado" }));
  }
  ops.push(...(await counterOps(deltas)));
  await commitChunks(ops);
  for (const domain of domains) await recomputeCompanyFlags(domain);
}

const opts = { region: REGION };

export const updateSettings = onCall(opts, async (req) => {
  await requireMaster(req);
  await updateSettingsImpl(req.data);
  return { ok: true };
});

export const updateSdr = onCall(opts, async (req) => {
  await requireMaster(req);
  await updateSdrImpl(req.data);
  return { ok: true };
});

export const reassignCompany = onCall(opts, async (req) => {
  await requireMaster(req);
  await reassignCompanyImpl(req.data);
  return { ok: true };
});

export const addDoNotContact = onCall(opts, async (req) => {
  await requireMaster(req);
  await addDoNotContactImpl(req.data);
  return { ok: true };
});

export interface CreditSummary {
  month: string;
  /** Email credits still spendable this month (same rule as reserveCredits). */
  emailRemaining: number;
  /** Credits per email reveal, so the client can turn reveals into credits. */
  emailCost: number;
}

/** Month budget readable by any signed-in user (creditUsage itself is master-only). */
export async function getCreditSummaryImpl(now: Date = new Date()): Promise<CreditSummary> {
  const s = await getSettings();
  const month = monthKey(now, s.timezone);
  const usage = (await db.doc(`creditUsage/${month}`).get()).data() as Partial<CreditUsage> | undefined;
  return {
    month,
    emailRemaining: emailRemaining({ emailSpent: usage?.emailSpent ?? 0, phoneSpent: usage?.phoneSpent ?? 0 }, s),
    emailCost: s.creditCost.email,
  };
}

export const getCreditSummary = onCall(opts, async (req) => {
  await requireUser(req);
  return getCreditSummaryImpl();
});
