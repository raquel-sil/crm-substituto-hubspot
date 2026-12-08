"use client";

import { collection, doc, onSnapshot, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState, type ReactNode } from "react";
import { mergeSettings, type Settings } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { RequireMaster } from "@/components/RequireMaster";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

interface Draft {
  personTitles: string;
  employeeRanges: string;
  industries: string;
  dailyLeadTarget: string;
  monthlyCreditCap: string;
  phoneReserve: string;
  emailCost: string;
  phoneCost: string;
  ownershipDays: string;
  masterEmails: string;
  hubspotSyncEnabled: boolean;
  invitesPerDay: string;
  invitesPerWeek: string;
  messagesPerDay: string;
  commentsPerDay: string;
  profileViewsPerDay: string;
  emailsPerDay: string;
  minSpacingSeconds: string;
  maxSpacingSeconds: string;
  businessStart: string;
  businessEnd: string;
  defaultCadenceId: string;
  connectionWaitBusinessDays: string;
  oooPauseDays: string;
  oooMaxResumes: string;
  replyEscalationBusinessHours: string;
  botClickMinSeconds: string;
  geminiModel: string;
}

const LIMIT_KEYS = [
  "invitesPerDay",
  "invitesPerWeek",
  "messagesPerDay",
  "commentsPerDay",
  "profileViewsPerDay",
  "emailsPerDay",
  "minSpacingSeconds",
  "maxSpacingSeconds",
] as const;
const ENGINE_SCALARS = [
  "connectionWaitBusinessDays",
  "oooPauseDays",
  "oooMaxResumes",
  "replyEscalationBusinessHours",
  "botClickMinSeconds",
] as const;

const lines = (list: string[]) => list.join("\n");
const parseLines = (text: string) =>
  text
    .split(/\r?\n/) // one item per line: employee ranges contain commas
    .map((s) => s.trim())
    .filter(Boolean);

function toDraft(s: Settings): Draft {
  return {
    personTitles: lines(s.apolloCriteria.personTitles),
    employeeRanges: lines(s.apolloCriteria.employeeRanges),
    industries: lines(s.apolloCriteria.industries),
    dailyLeadTarget: String(s.dailyLeadTarget),
    monthlyCreditCap: String(s.monthlyCreditCap),
    phoneReserve: String(s.phoneReserve),
    emailCost: String(s.creditCost.email),
    phoneCost: String(s.creditCost.phone),
    ownershipDays: String(s.ownershipDays),
    masterEmails: lines(s.masterEmails),
    hubspotSyncEnabled: s.hubspotSyncEnabled,
    ...(Object.fromEntries(LIMIT_KEYS.map((k) => [k, String(s.limits[k])])) as Record<(typeof LIMIT_KEYS)[number], string>),
    businessStart: s.businessHours.start,
    businessEnd: s.businessHours.end,
    defaultCadenceId: s.defaultCadenceId ?? "",
    ...(Object.fromEntries(ENGINE_SCALARS.map((k) => [k, String(s[k])])) as Record<(typeof ENGINE_SCALARS)[number], string>),
    geminiModel: s.geminiModel,
  };
}

const NUMBER_FIELDS = [
  "dailyLeadTarget",
  "monthlyCreditCap",
  "phoneReserve",
  "emailCost",
  "phoneCost",
  "ownershipDays",
  ...LIMIT_KEYS,
  ...ENGINE_SCALARS,
] as const;
const EMPTY_NUMBER_MESSAGE = "Preencha este campo com um número.";

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Only changed fields; nested objects (apolloCriteria, creditCost) go whole when any part changed. */
function buildPatch(current: Settings, draft: Draft): Partial<Settings> {
  const patch: Partial<Settings> = {};
  const num = (v: string) => (v.trim() === "" ? NaN : Number(v));
  for (const k of ["dailyLeadTarget", "monthlyCreditCap", "phoneReserve", "ownershipDays"] as const) {
    const n = num(draft[k]);
    if (n !== current[k]) patch[k] = n;
  }
  const criteria = {
    personTitles: parseLines(draft.personTitles),
    employeeRanges: parseLines(draft.employeeRanges),
    industries: parseLines(draft.industries),
  };
  const c = current.apolloCriteria;
  if (
    !sameList(criteria.personTitles, c.personTitles) ||
    !sameList(criteria.employeeRanges, c.employeeRanges) ||
    !sameList(criteria.industries, c.industries)
  ) {
    patch.apolloCriteria = criteria;
  }
  const cost = { email: num(draft.emailCost), phone: num(draft.phoneCost) };
  if (cost.email !== current.creditCost.email || cost.phone !== current.creditCost.phone) patch.creditCost = cost;
  const masters = parseLines(draft.masterEmails).map((e) => e.toLowerCase());
  if (!sameList(masters, current.masterEmails)) patch.masterEmails = masters;
  if (draft.hubspotSyncEnabled !== current.hubspotSyncEnabled) patch.hubspotSyncEnabled = draft.hubspotSyncEnabled;
  // limits and businessHours are sent whole when any part changed (the server validates them as a unit).
  const limits = Object.fromEntries(LIMIT_KEYS.map((k) => [k, num(draft[k])])) as Settings["limits"];
  if (LIMIT_KEYS.some((k) => limits[k] !== current.limits[k])) patch.limits = limits;
  if (draft.businessStart !== current.businessHours.start || draft.businessEnd !== current.businessHours.end) {
    patch.businessHours = { start: draft.businessStart, end: draft.businessEnd };
  }
  const cadenceId = draft.defaultCadenceId || null;
  if (cadenceId !== current.defaultCadenceId) patch.defaultCadenceId = cadenceId;
  for (const k of ENGINE_SCALARS) {
    const n = num(draft[k]);
    if (n !== current[k]) patch[k] = n;
  }
  const model = draft.geminiModel.trim();
  if (model !== current.geminiModel) patch.geminiModel = model;
  return patch;
}

const inputCls = "rounded border px-3 py-2 text-sm";

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-zinc-500">{hint}</span>}
    </label>
  );
}

function Config() {
  const [current, setCurrent] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [searching, setSearching] = useState(false);
  const [cadences, setCadences] = useState<{ id: string; name: string }[]>([]);

  useEffect(() => {
    return onSnapshot(
      query(collection(getDb(), "cadences"), where("status", "==", "active")),
      (snap) => setCadences(snap.docs.map((d) => ({ id: d.id, name: String(d.data().name ?? d.id) }))),
      () => undefined,
    );
  }, []);

  useEffect(() => {
    return onSnapshot(
      doc(getDb(), "config", "settings"),
      (snap) => {
        const s = mergeSettings(snap.exists() ? (snap.data() as Partial<Settings>) : undefined);
        setCurrent(s);
        setDraft((d) => d ?? toDraft(s)); // do not clobber edits in progress
      },
      (e) => setError(errorMessage(e)),
    );
  }, []);

  if (!current || !draft) {
    return error ? (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    ) : (
      <p className="text-sm text-zinc-500">Carregando...</p>
    );
  }

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft({ ...draft, [k]: v });
  const patch = buildPatch(current, draft);
  const dirty = Object.keys(patch).length > 0;
  const emptyNumbers = NUMBER_FIELDS.filter((k) => draft[k].trim() === "");

  const save = async () => {
    setError(null);
    setMessage(null);
    if (emptyNumbers.length > 0) {
      // Never send NaN: the empty fields show their own inline message.
      setError("Preencha todos os campos numéricos antes de salvar.");
      return;
    }
    const lim = patch.limits;
    if (lim && lim.minSpacingSeconds > lim.maxSpacingSeconds) {
      setError("O espaçamento mínimo não pode ser maior que o máximo.");
      return;
    }
    if (draft.businessStart >= draft.businessEnd) {
      setError("O início do horário comercial deve ser anterior ao fim.");
      return;
    }
    setBusy(true);
    try {
      await httpsCallable(getFirebaseFunctions(), "updateSettings")(patch);
      setMessage("Configurações salvas.");
      setDraft(toDraft(mergeSettings({ ...current, ...patch })));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const runNow = async () => {
    setBusy(true);
    setSearching(true);
    setError(null);
    setMessage(null);
    try {
      // The search may run for up to 540 s on the server; the SDK default timeout is 70 s.
      const r = await httpsCallable<unknown, { created: number; stoppedBy: string }>(
        getFirebaseFunctions(),
        "runApolloSearchNow",
        { timeout: 560_000 },
      )();
      setMessage(`Busca concluída: ${r.data.created} contatos criados (parada: ${r.data.stoppedBy}).`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      setSearching(false);
    }
  };

  const registerWebhooks = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const r = await httpsCallable<unknown, { created: string[]; existing: string[] }>(
        getFirebaseFunctions(),
        "registerUnipileWebhooks",
      )();
      setMessage(`Webhooks registrados: ${r.data.created.length} criados, ${r.data.existing.length} já existiam.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const numInput = (label: string, key: (typeof NUMBER_FIELDS)[number], hint?: string) => (
    <Field label={label} hint={hint}>
      <input
        type="number"
        className={inputCls}
        value={draft[key]}
        onChange={(e) => set(key, e.target.value)}
      />
      {draft[key].trim() === "" && <span className="text-xs text-red-700">{EMPTY_NUMBER_MESSAGE}</span>}
    </Field>
  );

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <h1 className="text-xl font-semibold">Configurações</h1>
      <section className="flex flex-col gap-3 rounded border p-4">
        <h2 className="font-medium">Busca automática no Apollo</h2>
        <p className="text-sm">Localização: Brasil (fixo)</p>
        <Field label="Cargos" hint="Um por linha">
          <textarea className={inputCls} rows={5} value={draft.personTitles} onChange={(e) => set("personTitles", e.target.value)} />
        </Field>
        <Field label="Faixas de funcionários" hint='Uma por linha, no formato "51,200"'>
          <textarea className={inputCls} rows={3} value={draft.employeeRanges} onChange={(e) => set("employeeRanges", e.target.value)} />
        </Field>
        <Field label="Setores" hint="Um por linha; vazio = todos">
          <textarea className={inputCls} rows={3} value={draft.industries} onChange={(e) => set("industries", e.target.value)} />
        </Field>
        {numInput("Meta diária de leads", "dailyLeadTarget")}
        <div>
          <button type="button" disabled={busy} onClick={() => void runNow()} className="rounded border px-3 py-2 text-sm hover:bg-black/5 disabled:opacity-50">
            {searching ? "Buscando…" : "Rodar busca agora"}
          </button>
        </div>
      </section>
      <section className="flex flex-col gap-3 rounded border p-4">
        <h2 className="font-medium">Créditos</h2>
        {numInput("Teto mensal de créditos", "monthlyCreditCap")}
        {numInput("Reserva de telefone", "phoneReserve")}
        {numInput("Custo por crédito de e-mail", "emailCost")}
        {numInput("Custo por crédito de telefone", "phoneCost")}
      </section>
      <section className="flex flex-col gap-3 rounded border p-4">
        <h2 className="font-medium">Posse e acesso</h2>
        {numInput("Prazo de posse (dias)", "ownershipDays")}
        <Field label="E-mails master" hint="Um por linha, apenas @startrh.io">
          <textarea className={inputCls} rows={3} value={draft.masterEmails} onChange={(e) => set("masterEmails", e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={draft.hubspotSyncEnabled} onChange={(e) => set("hubspotSyncEnabled", e.target.checked)} />
          Sincronização diária do HubSpot ligada
        </label>
      </section>
      <section className="flex flex-col gap-3 rounded border p-4">
        <h2 className="font-medium">Motor de cadências</h2>
        <h3 className="text-sm font-medium">Limites por conta</h3>
        {numInput("Convites por dia", "invitesPerDay")}
        {numInput("Convites por semana", "invitesPerWeek")}
        {numInput("Mensagens por dia", "messagesPerDay")}
        {numInput("Comentários por dia", "commentsPerDay")}
        {numInput("Visualizações de perfil por dia", "profileViewsPerDay")}
        {numInput("E-mails por dia", "emailsPerDay")}
        {numInput("Espaçamento mínimo entre ações (segundos)", "minSpacingSeconds")}
        {numInput("Espaçamento máximo entre ações (segundos)", "maxSpacingSeconds")}
        <h3 className="text-sm font-medium">Horário comercial (dias úteis)</h3>
        <Field label="Início do horário comercial">
          <input type="time" className={inputCls} value={draft.businessStart} onChange={(e) => set("businessStart", e.target.value)} />
        </Field>
        <Field label="Fim do horário comercial">
          <input type="time" className={inputCls} value={draft.businessEnd} onChange={(e) => set("businessEnd", e.target.value)} />
        </Field>
        <Field label="Cadência padrão do rodízio">
          <select className={inputCls} value={draft.defaultCadenceId} onChange={(e) => set("defaultCadenceId", e.target.value)}>
            <option value="">Nenhuma</option>
            {cadences.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        {numInput("Dias úteis de espera por conexão", "connectionWaitBusinessDays")}
        {numInput("Dias de pausa por ausência", "oooPauseDays")}
        {numInput("Máximo de retomadas por ausência", "oooMaxResumes")}
        {numInput("Horas úteis até repassar ao master", "replyEscalationBusinessHours")}
        {numInput("Segundos do filtro de robô", "botClickMinSeconds")}
        <Field label="Modelo do Gemini">
          <input className={inputCls} value={draft.geminiModel} onChange={(e) => set("geminiModel", e.target.value)} />
        </Field>
        <div>
          <button type="button" disabled={busy} onClick={() => void registerWebhooks()} className="rounded border px-3 py-2 text-sm hover:bg-black/5 disabled:opacity-50">
            Registrar webhooks do Unipile
          </button>
        </div>
      </section>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-green-700">
          {message}
        </p>
      )}
      <div>
        <button type="button" disabled={busy || !dirty} onClick={() => void save()} className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50">
          Salvar
        </button>
      </div>
    </div>
  );
}

export default function ConfiguracoesPage() {
  return (
    <RequireMaster>
      <Config />
    </RequireMaster>
  );
}
