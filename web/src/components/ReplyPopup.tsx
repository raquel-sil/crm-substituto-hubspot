"use client";

import { collection, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CompanyName, ContactName } from "@/components/LeadLabel";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

interface AlertItem {
  id: string;
  ownerEmail: string;
  contactId: string;
  companyDomain: string;
  channel: string;
  text: string;
  subject: string | null;
  status: string;
  escalatedAtMs: number | null;
  createdAtMs: number;
}

type Category = "negativa" | "ausencia" | "automatica";
const CATEGORIES: Array<{ value: Category; label: string }> = [
  { value: "negativa", label: "Negativa" },
  { value: "ausencia", label: "Ausência" },
  { value: "automatica", label: "Resposta automática" },
];
const CHANNEL_LABEL: Record<string, string> = { email: "E-mail", linkedin: "LinkedIn" };

/** Statuses of an alert that still belongs in the modal: pending plus the claims in progress. */
const OPEN_STATUSES = ["pending", "answering", "reclassifying"];

function toItem(d: { id: string; data: () => Record<string, unknown> }): AlertItem {
  const x = d.data() as Record<string, { toMillis?: () => number } | string | null | undefined>;
  const ms = (v: unknown): number | null => {
    const t = (v as { toMillis?: () => number } | null | undefined)?.toMillis?.();
    return typeof t === "number" ? t : null;
  };
  return {
    id: d.id,
    ownerEmail: String(x.ownerEmail ?? ""),
    contactId: String(x.contactId ?? ""),
    companyDomain: String(x.companyDomain ?? ""),
    channel: String(x.channel ?? ""),
    text: String(x.text ?? ""),
    subject: typeof x.subject === "string" ? x.subject : null,
    status: String(x.status ?? "pending"),
    escalatedAtMs: ms(x.escalatedAt),
    createdAtMs: ms(x.createdAt) ?? 0,
  };
}

/** Send failures arrive as `internal` with a pt-BR server message; a bare "INTERNAL" gets the generic text. */
function popupErrorMessage(e: unknown): string {
  const code = (e as { code?: string })?.code ?? "";
  const raw = (e as { message?: unknown })?.message;
  const msg = typeof raw === "string" ? raw.replace(/^\s*FirebaseError:\s*/, "").trim() : "";
  if (code.includes("internal") && msg && msg.toUpperCase() !== "INTERNAL") return msg;
  return errorMessage(e);
}

const callAction = async (name: string, data: unknown): Promise<void> => {
  await httpsCallable(getFirebaseFunctions(), name)(data);
};

type Mode = "none" | "answer" | "reclassify" | "phone";
interface Draft {
  mode: Mode;
  answer: string;
  note: string;
}
const EMPTY_DRAFT: Draft = { mode: "none", answer: "", note: "" };

interface ModalProps {
  alert: AlertItem;
  position: string | null;
  onBack: (() => void) | null;
  draft: Draft;
  read: boolean;
  error: string | null;
  submitting: boolean;
  onDraft: (patch: Partial<Draft>) => void;
  onRead: (id: string) => void;
  onError: (msg: string) => void;
  onRun: (name: string, data: unknown) => void;
}

function AlertModal({ alert, position, onBack, draft, read, error, submitting, onDraft, onRead, onError, onRun }: ModalProps) {
  const box = useRef<HTMLDivElement>(null);
  const alertId = alert.id;
  const handleRead = useCallback(() => onRead(alertId), [onRead, alertId]);

  // Scroll gate: re-checked on mount and whenever the content or its size changes
  // (a short message without overflow counts as read). Scrolling is handled in onScroll.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || read) return;
    const check = () => {
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) handleRead();
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [alert.text, read, handleRead]);

  const sending = alert.status !== "pending" || submitting;
  const disabled = !read || sending;
  const btn = "rounded border px-3 py-2 text-sm disabled:opacity-50";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reply-popup-title"
        className="flex max-h-[90vh] w-full max-w-xl flex-col gap-3 rounded border bg-background p-5 text-foreground shadow-xl"
      >
        <div className="flex items-center justify-between">
          <h2 id="reply-popup-title" className="text-lg font-semibold">
            Resposta de lead
          </h2>
          {position && <span className="text-sm text-zinc-500">{position}</span>}
        </div>
        <p className="text-sm">
          <strong data-testid="reply-contact"><ContactName contactId={alert.contactId} /></strong> ·{" "}
          <CompanyName domain={alert.companyDomain} /> · {CHANNEL_LABEL[alert.channel] ?? alert.channel}
        </p>
        {alert.subject && <p className="text-sm opacity-70">Assunto: {alert.subject}</p>}
        <div
          ref={box}
          data-testid="reply-text"
          onScroll={() => {
            const el = box.current;
            if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 4) handleRead();
          }}
          className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded border bg-foreground/5 p-3 text-sm"
        >
          {alert.text}
        </div>
        {!read && <p className="text-xs text-zinc-500">Role até o fim da mensagem para liberar as ações.</p>}
        {sending && <p className="text-sm opacity-70">Enviando…</p>}

        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} disabled={disabled} onClick={() => onDraft({ mode: "answer" })}>
            Responder
          </button>
          <button type="button" className={btn} disabled={disabled} onClick={() => onDraft({ mode: "reclassify" })}>
            Reclassificar
          </button>
          <button type="button" className={btn} disabled={disabled} onClick={() => onDraft({ mode: "phone" })}>
            Tratei por telefone
          </button>
          {onBack && (
            <button type="button" className={btn} disabled={sending} onClick={onBack}>
              Voltar
            </button>
          )}
        </div>

        {draft.mode === "answer" && (
          <div className="flex flex-col gap-2">
            <label htmlFor="reply-answer" className="text-sm">
              Resposta
            </label>
            <textarea
              id="reply-answer"
              value={draft.answer}
              onChange={(e) => onDraft({ answer: e.target.value })}
              rows={4}
              className="rounded border bg-background p-2 text-sm text-foreground"
            />
            <button
              type="button"
              className={btn}
              disabled={sending}
              onClick={() => {
                if (!draft.answer.trim()) return onError("Escreva a resposta");
                onRun("answerReplyAlert", { alertId: alert.id, text: draft.answer.trim() });
              }}
            >
              Enviar resposta
            </button>
          </div>
        )}
        {draft.mode === "reclassify" && (
          <div className="flex flex-wrap gap-2">
            {CATEGORIES.map((c) => (
              <button
                key={c.value}
                type="button"
                className={btn}
                disabled={sending}
                onClick={() => onRun("reclassifyReplyAlert", { alertId: alert.id, category: c.value })}
              >
                {c.label}
              </button>
            ))}
          </div>
        )}
        {draft.mode === "phone" && (
          <div className="flex flex-col gap-2">
            <label htmlFor="reply-note" className="text-sm">
              Nota
            </label>
            <textarea
              id="reply-note"
              value={draft.note}
              onChange={(e) => onDraft({ note: e.target.value })}
              rows={3}
              className="rounded border bg-background p-2 text-sm text-foreground"
            />
            <button
              type="button"
              className={btn}
              disabled={sending}
              onClick={() => {
                if (!draft.note.trim()) return onError("Escreva a nota");
                onRun("handleReplyByPhone", { alertId: alert.id, note: draft.note.trim() });
              }}
            >
              Confirmar
            </button>
          </div>
        )}
        {error && alert.status === "pending" && (
          <p role="alert" className="text-sm text-red-700 dark:text-red-400">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

export function ReplyPopup() {
  const { user } = useAuth();
  const email = user?.email;
  const isMaster = user?.role === "master";
  const [mine, setMine] = useState<AlertItem[]>([]);
  const [others, setOthers] = useState<AlertItem[]>([]);
  const [opened, setOpened] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Per-alert state lives here: the modal remounts when the selection changes or the alert is re-claimed.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [reads, setReads] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [submitting, setSubmitting] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!email) return;
    // The callables move an alert to answering/reclassifying while they work; it stays in the modal.
    const q = query(
      collection(getDb(), "replyAlerts"),
      where("ownerEmail", "==", email),
      where("status", "in", OPEN_STATUSES),
      orderBy("createdAt"),
    );
    return onSnapshot(q, (snap) => setMine(snap.docs.map(toItem)));
  }, [email]);

  useEffect(() => {
    if (!email || !isMaster) return;
    // Status-only filter (no composite index): escalatedAt and owner are filtered client-side.
    const q = query(collection(getDb(), "replyAlerts"), where("status", "in", OPEN_STATUSES));
    return onSnapshot(q, (snap) =>
      setOthers(
        snap.docs
          .map(toItem)
          .filter((a) => a.escalatedAtMs !== null && a.ownerEmail !== email)
          .sort((a, b) => (a.escalatedAtMs ?? 0) - (b.escalatedAtMs ?? 0)),
      ),
    );
  }, [email, isMaster]);

  // The selection is sticky: it only changes when the selected alert leaves the open statuses.
  const nextSelected = mine.some((a) => a.id === selectedId) ? selectedId : (mine[0]?.id ?? null);
  if (nextSelected !== selectedId) setSelectedId(nextSelected);

  const markRead = useCallback((id: string) => setReads((r) => (r[id] ? r : { ...r, [id]: true })), []);

  if (!email) return null;

  const patchDraft = (id: string, patch: Partial<Draft>) => {
    setDrafts((d) => ({ ...d, [id]: { ...(d[id] ?? EMPTY_DRAFT), ...patch } }));
    setErrors((e) => ({ ...e, [id]: null }));
  };
  const run = async (id: string, name: string, data: unknown) => {
    setSubmitting((s) => ({ ...s, [id]: true }));
    setErrors((e) => ({ ...e, [id]: null }));
    try {
      await callAction(name, data);
    } catch (err) {
      setErrors((e) => ({ ...e, [id]: popupErrorMessage(err) }));
    } finally {
      setSubmitting((s) => ({ ...s, [id]: false }));
    }
  };

  const band = others.filter((a) => a.status === "pending");
  const current = mine.find((a) => a.id === nextSelected);
  const openedAlert = !current && opened ? others.find((a) => a.id === opened) : undefined;
  const shown = current ?? openedAlert;

  return (
    <>
      {isMaster && band.length > 0 && (
        <div className="border-b border-amber-500/60 bg-amber-500/15 p-3 text-sm text-foreground">
          <strong>Respostas sem retorno</strong>
          <ul className="mt-2 flex flex-col gap-1">
            {band.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-2">
                <span>
                  {a.ownerEmail} · {a.companyDomain} · {CHANNEL_LABEL[a.channel] ?? a.channel}
                </span>
                <button type="button" className="rounded border px-3 py-1" onClick={() => setOpened(a.id)}>
                  Abrir resposta
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {shown && (
        <AlertModal
          key={shown.id}
          alert={shown}
          position={current && mine.length > 1 ? `${mine.indexOf(current) + 1} de ${mine.length}` : null}
          onBack={current ? null : () => setOpened(null)}
          draft={drafts[shown.id] ?? EMPTY_DRAFT}
          read={Boolean(reads[shown.id])}
          error={errors[shown.id] ?? null}
          submitting={Boolean(submitting[shown.id])}
          onDraft={(patch) => patchDraft(shown.id, patch)}
          onRead={markRead}
          onError={(msg) => setErrors((e) => ({ ...e, [shown.id]: msg }))}
          onRun={(name, data) => void run(shown.id, name, data)}
        />
      )}
    </>
  );
}
