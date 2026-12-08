"use client";

import { httpsCallable } from "firebase/functions";
import { useState } from "react";
import {
  MAX_STEPS,
  SAMPLE_TEMPLATE_VARS,
  TEMPLATE_PLACEHOLDER,
  normalizeSteps,
  sameSteps,
  TEMPLATE_VARS,
  TEMPLATE_VAR_LABEL,
  type CadenceChannel,
  type CadenceStep,
  type TemplateVar,
} from "@crm/shared";
import { CADENCE_CHANNEL_LABEL, errorMessage } from "@/components/labels";
import { getFirebaseFunctions } from "@/lib/firebase";

const CHANNELS = Object.keys(CADENCE_CHANNEL_LABEL) as CadenceChannel[];
const inputCls = "rounded border px-3 py-2 text-sm";

let nextStepId = 0;
const newId = () => nextStepId++;

interface DraftStep {
  id: number;
  channel: CadenceChannel;
  delay: string;
  subject: string;
  body: string;
  thread: boolean;
}

export interface CadenceEditorProps {
  /** Present when editing an existing cadence. */
  cadenceId?: string;
  initial?: { name: string; steps: CadenceStep[] };
  onSaved?: (cadenceId: string) => void;
  /** Archived cadences cannot be edited. */
  readOnly?: boolean;
}

const render = (text: string) =>
  text.replace(TEMPLATE_PLACEHOLDER, (_m, name: string) => SAMPLE_TEMPLATE_VARS[name as TemplateVar] ?? `{{${name}}}`);

/** Steps that may reply in the same thread: an email with some email before it. */
const canThread = (steps: DraftStep[], i: number) =>
  steps[i].channel === "email" && steps.slice(0, i).some((s) => s.channel === "email");

/** Same rules and messages as the server (shared normalizeSteps). */
function buildSteps(steps: DraftStep[]): { steps: CadenceStep[] } | { error: string } {
  return normalizeSteps(
    steps.map((s, i) => {
      const delay = s.delay.trim() === "" ? NaN : Number(s.delay);
      const step: Record<string, unknown> = { channel: s.channel, delayBusinessDays: delay, body: s.body };
      if (s.channel === "email") {
        step.subject = s.subject;
        if (s.thread && canThread(steps, i)) step.threadWithPrevious = true;
      }
      return step;
    }),
  );
}

export function CadenceEditor({ cadenceId, initial, onSaved, readOnly }: CadenceEditorProps) {


  const [name, setName] = useState(initial?.name ?? "");
  const [steps, setSteps] = useState<DraftStep[]>(() =>
    (initial?.steps ?? [{ channel: "email" as const, delayBusinessDays: 0, subject: "", body: "" }]).map((s) => ({
      id: newId(),
      channel: s.channel,
      delay: String(s.delayBusinessDays),
      subject: s.subject ?? "",
      body: s.body,
      thread: s.threadWithPrevious === true,
    })),
  );
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const patch = (i: number, p: Partial<DraftStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  const move = (i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= steps.length) return;
    const copy = [...steps];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    setSteps(copy);
  };

  const save = async () => {
    setError(null);
    setMessage(null);
    if (!name.trim()) {
      setError("Informe o nome da cadência.");
      return;
    }
    const built = buildSteps(steps);
    if ("error" in built) {
      setError(`${built.error}.`);
      return;
    }
    setBusy(true);
    try {
      const fns = getFirebaseFunctions();
      if (cadenceId) {
        // Steps go only when they differ from what was loaded; a rename never creates a version.
        const initialSteps = normalizeSteps(initial?.steps ?? []);
        const unchanged = "steps" in initialSteps && sameSteps(initialSteps.steps, built.steps);
        const payload: Record<string, unknown> = { cadenceId, name: name.trim() };
        if (!unchanged) payload.steps = built.steps;
        const r = await httpsCallable<unknown, { version: number; newVersion: boolean }>(fns, "updateCadence")(payload);
        setMessage(
          r.data?.newVersion
            ? "Cadência salva. Inscrições em andamento continuam na versão anterior."
            : "Cadência salva.",
        );
        onSaved?.(cadenceId);
      } else {
        const r = await httpsCallable<unknown, { cadenceId: string }>(fns, "createCadence")({
          name: name.trim(),
          steps: built.steps,
        });
        setMessage("Cadência criada.");
        onSaved?.(r.data.cadenceId);
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset disabled={readOnly} className="flex max-w-3xl flex-col gap-4">
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Nome da cadência</span>
        <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} />
      </label>

      <section className="rounded border p-3 text-sm">
        <h2 className="font-medium">Variáveis disponíveis</h2>
        <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
          {TEMPLATE_VARS.map((v) => (
            <li key={v}>
              <code>{`{{${v}}}`}</code> <span className="text-zinc-500">{TEMPLATE_VAR_LABEL[v]}</span>
            </li>
          ))}
        </ul>
      </section>

      {steps.map((s, i) => {
        const n = i + 1;
        return (
          <section key={s.id} className="flex flex-col gap-2 rounded border p-3">
            <div className="flex items-center justify-between">
              <h2 className="font-medium">Passo {n}</h2>
              <div className="flex gap-2 text-sm">
                <button type="button" aria-label={`Mover passo ${n} para cima`} disabled={i === 0} onClick={() => move(i, -1)} className="rounded border px-2 disabled:opacity-40">
                  ↑
                </button>
                <button type="button" aria-label={`Mover passo ${n} para baixo`} disabled={i === steps.length - 1} onClick={() => move(i, 1)} className="rounded border px-2 disabled:opacity-40">
                  ↓
                </button>
                <button type="button" aria-label={`Remover passo ${n}`} disabled={steps.length === 1} onClick={() => setSteps(steps.filter((_, j) => j !== i))} className="rounded border px-2 disabled:opacity-40">
                  Remover
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-3">
              <label className="flex flex-col gap-1 text-sm">
                <span>Canal do passo {n}</span>
                <select className={inputCls} value={s.channel} onChange={(e) => patch(i, { channel: e.target.value as CadenceChannel })}>
                  {CHANNELS.map((c) => (
                    <option key={c} value={c}>
                      {CADENCE_CHANNEL_LABEL[c]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>Atraso do passo {n} (dias úteis)</span>
                <input type="number" min={0} max={30} className={inputCls} value={s.delay} onChange={(e) => patch(i, { delay: e.target.value })} />
              </label>
            </div>
            {s.channel === "email" && (
              <label className="flex flex-col gap-1 text-sm">
                <span>Assunto do passo {n}</span>
                <input className={inputCls} value={s.subject} onChange={(e) => patch(i, { subject: e.target.value })} />
              </label>
            )}
            {s.channel === "linkedin_invite" ? (
              <p className="text-xs text-zinc-500">O convite do LinkedIn vai sem nota.</p>
            ) : (
              <label className="flex flex-col gap-1 text-sm">
                <span>{s.channel === "call" || s.channel === "task" ? `Instruções do passo ${n}` : `Mensagem do passo ${n}`}</span>
                <textarea className={inputCls} rows={4} value={s.body} onChange={(e) => patch(i, { body: e.target.value })} />
              </label>
            )}
            {canThread(steps, i) && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.thread} onChange={(e) => patch(i, { thread: e.target.checked })} />
                <span>Responder na mesma conversa do e-mail anterior (passo {n})</span>
              </label>
            )}
            {(s.subject || s.body) && s.channel !== "linkedin_invite" && (
              <div className="rounded bg-zinc-50 p-2 text-sm">
                <p className="text-xs text-zinc-500">Prévia com dados de exemplo</p>
                {s.channel === "email" && s.subject && <p className="font-medium">{render(s.subject)}</p>}
                {s.body && <p className="whitespace-pre-wrap">{render(s.body)}</p>}
              </div>
            )}
          </section>
        );
      })}

      <div>
        <button type="button" disabled={steps.length >= MAX_STEPS} onClick={() => setSteps([...steps, { id: newId(), channel: "email", delay: "2", subject: "", body: "", thread: false }])} className="rounded border px-3 py-2 text-sm hover:bg-black/5 disabled:opacity-50">
          Adicionar passo
        </button>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {message && <p role="status" className="text-sm text-green-700">{message}</p>}
      {!readOnly && (
      <div>
        <button type="button" disabled={busy} onClick={() => void save()} className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50">
          Salvar
        </button>
      </div>
      )}
    </fieldset>
  );
}
