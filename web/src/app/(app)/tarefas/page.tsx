"use client";

import { collection, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState } from "react";
import type { SdrTask } from "@crm/shared";
import { CompanyName, ContactName } from "@/components/LeadLabel";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

type Row = { id: string; task: SdrTask };

const KIND_LABEL: Record<SdrTask["kind"], string> = { call: "Ligação", task: "Tarefa" };
const formatDue = (at: SdrTask["dueAt"]) =>
  at.toDate().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });

export default function TarefasPage() {
  const { user } = useAuth();
  const [rows, setRows] = useState<Row[]>([]);
  const [completing, setCompleting] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const email = user?.email;
  const isMaster = user?.role === "master";
  // Master only: "Todas" lists every SDR's open tasks (e.g. after an SDR leaves). SDRs see their own.
  const [scope, setScope] = useState<"mine" | "all">("mine");
  const all = isMaster && scope === "all";
  useEffect(() => {
    if (!email) return;
    const filters = [
      ...(all ? [] : [where("ownerEmail", "==", email)]),
      where("status", "==", "open"),
      orderBy("dueAt", "asc"),
    ];
    return onSnapshot(
      query(collection(getDb(), "sdrTasks"), ...filters),
      (snap) => {
        setError(null);
        setRows(snap.docs.map((d) => ({ id: d.id, task: d.data() as SdrTask })));
      },
      (e) => setError(errorMessage(e)),
    );
  }, [email, all]);

  const send = async (id: string, payload: { outcome: "done" | "skipped"; note?: string }) => {
    setBusy(id);
    setError(null);
    try {
      await httpsCallable(getFirebaseFunctions(), "completeSdrTask")({ taskId: id, ...payload });
      setCompleting(null);
      setNote("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="max-w-3xl space-y-4">
      <h1 className="text-xl font-semibold">Tarefas</h1>
      {isMaster && (
        <div className="flex items-center gap-4 text-sm">
          <label className="flex items-center gap-1">
            <input type="radio" name="scope" checked={scope === "mine"} onChange={() => setScope("mine")} />
            Minhas
          </label>
          <label className="flex items-center gap-1">
            <input type="radio" name="scope" checked={scope === "all"} onChange={() => setScope("all")} />
            Todas
          </label>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {rows.length === 0 && !error ? (
        <p className="text-sm text-zinc-500">Nenhuma tarefa aberta.</p>
      ) : (
        <ul className="space-y-2">
          {rows.map(({ id, task }) => {
            const overdue = task.dueAt.toDate().getTime() < now;
            const needsNote = task.kind === "call";
            return (
              <li
                key={id}
                className={`space-y-2 rounded border border-l-4 px-3 py-2 text-sm ${overdue ? "border-red-600 bg-red-50" : "border-zinc-200"}`}
              >
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="font-medium">{KIND_LABEL[task.kind]}</span>
                  <ContactName contactId={task.contactId} />
                  <CompanyName domain={task.companyDomain} />
                  {all && <span className="text-zinc-500">{task.ownerEmail}</span>}
                  <span className={overdue ? "font-medium text-red-700" : "text-zinc-500"}>
                    {overdue ? "Atrasada · " : "Prazo · "}
                    {formatDue(task.dueAt)}
                  </span>
                </div>
                <p>{task.instructions}</p>
                {completing === id ? (
                  <div className="space-y-2">
                    <label className="block">
                      <span className="block">Nota{needsNote ? "" : " (opcional)"}</span>
                      <textarea
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        rows={3}
                        className="w-full rounded border px-2 py-1"
                      />
                    </label>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busy === id || (needsNote && !note.trim())}
                        onClick={() => send(id, { outcome: "done", note: note.trim() })}
                        className="rounded bg-black px-3 py-1 text-white disabled:opacity-50"
                      >
                        Confirmar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCompleting(null);
                          setNote("");
                        }}
                        className="rounded border px-3 py-1"
                      >
                        Cancelar
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busy === id}
                      onClick={() => {
                        setCompleting(id);
                        setNote("");
                      }}
                      className="rounded bg-black px-3 py-1 text-white disabled:opacity-50"
                    >
                      Concluir
                    </button>
                    <button
                      type="button"
                      disabled={busy === id}
                      onClick={() => send(id, { outcome: "skipped" })}
                      className="rounded border px-3 py-1 disabled:opacity-50"
                    >
                      Pular
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
