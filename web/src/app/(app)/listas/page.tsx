"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { collection, limit, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useMemo, useState } from "react";
import { parseDomainList, type DomainJob } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

// Keep in sync with MAX_DOMAINS in functions/src/jobs/domainJobs.ts.
const MAX_DOMAINS = 200;
/** Worst-case email reveals per domain used for the credit estimate. */
const REVEALS_PER_DOMAIN = 3;

interface CreditSummary {
  month: string;
  emailRemaining: number;
  emailCost: number;
}

const STATUS_LABEL: Record<DomainJob["status"], string> = {
  queued: "Na fila",
  running: "Processando",
  done: "Concluída",
  stopped_budget: "Parada (orçamento de créditos)",
};

type JobRow = DomainJob & { id: string };

export default function ListasPage() {
  const { user } = useAuth();
  const router = useRouter();
  const [raw, setRaw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [credits, setCredits] = useState<CreditSummary | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const parsed = useMemo(() => parseDomainList(raw), [raw]);
  const tooMany = parsed.domains.length > MAX_DOMAINS;
  const estimate = parsed.domains.length * REVEALS_PER_DOMAIN * (credits?.emailCost ?? 1);
  const overBudget = credits !== null && parsed.domains.length > 0 && estimate > credits.emailRemaining;

  // Credit usage itself is master-only; the callable returns this month's email budget left.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    httpsCallable<void, CreditSummary>(getFirebaseFunctions(), "getCreditSummary")()
      .then((r) => {
        if (!cancelled) setCredits(r.data);
      })
      .catch(() => undefined); // the estimate still shows; only the remaining budget is missing
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const col = collection(getDb(), "domainJobs");
    const q =
      user.role === "master"
        ? query(col, orderBy("createdAt", "desc"), limit(30))
        : query(col, where("uploaderEmail", "==", user.email), orderBy("createdAt", "desc"), limit(30));
    return onSnapshot(
      q,
      (snap) => setJobs(snap.docs.map((d) => ({ ...(d.data() as DomainJob), id: d.id }))),
      (e) => setError(errorMessage(e)),
    );
  }, [user]);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    const text = await file.text();
    setRaw((prev) => (prev.trim() ? `${prev.trimEnd()}\n${text}` : text));
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await httpsCallable<{ raw: string }, { jobId: string }>(
        getFirebaseFunctions(),
        "submitDomainList",
      )({ raw });
      router.push(`/listas/${r.data.jobId}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <h1 className="text-xl font-semibold">Listas de domínios</h1>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Cole os domínios (um por linha, ou separados por vírgula ou ponto e vírgula)</span>
        <textarea
          aria-label="Domínios"
          rows={8}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          className="rounded border px-3 py-2 font-mono text-sm"
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Ou envie um arquivo .csv ou .txt</span>
        <input
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          onChange={(e) => {
            void onFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </label>
      {raw.trim() && (
        <section aria-label="Prévia" className="flex flex-col gap-2 rounded border p-3 text-sm">
          <p>
            <strong>{parsed.domains.length}</strong> domínios válidos
            {parsed.invalid.length > 0 && (
              <>
                , <strong>{parsed.invalid.length}</strong> inválidos
              </>
            )}
          </p>
          {tooMany && (
            <p role="alert" className="text-red-700">
              Máximo de {MAX_DOMAINS} domínios por lista. Remova {parsed.domains.length - MAX_DOMAINS} para enviar.
            </p>
          )}
          {parsed.domains.length > 0 && (
            <p>
              Custo estimado: até ~{estimate} créditos
              {credits && <> · restam {credits.emailRemaining} créditos de e-mail em {credits.month}</>}
            </p>
          )}
          {overBudget && (
            <div role="alert" className="flex flex-col gap-1 text-amber-800">
              <p>
                A estimativa passa do saldo de créditos do mês. A lista para quando o teto for atingido e os
                domínios restantes não são processados.
              </p>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                Entendo e quero enviar mesmo assim
              </label>
            </div>
          )}
          {parsed.domains.length > 0 && (
            <p className="break-words text-zinc-700">
              <span className="font-medium">Válidos: </span>
              {parsed.domains.join(", ")}
            </p>
          )}
          {parsed.invalid.length > 0 && (
            <p className="break-words text-red-700">
              <span className="font-medium">Inválidos (serão ignorados): </span>
              {parsed.invalid.join(", ")}
            </p>
          )}
        </section>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <div>
        <button
          type="button"
          disabled={busy || parsed.domains.length === 0 || tooMany || (overBudget && !confirmed)}
          onClick={() => void submit()}
          className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50"
        >
          Enviar lista
        </button>
      </div>
      <h2 className="mt-4 font-medium">Listas enviadas</h2>
      {jobs.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhuma lista enviada ainda.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="p-2">Enviada em</th>
              {user?.role === "master" && <th className="p-2">Por</th>}
              <th className="p-2">Domínios</th>
              <th className="p-2">Status</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className="border-b">
                <td className="p-2">
                  <Link href={`/listas/${j.id}`} className="text-blue-700 hover:underline">
                    {j.createdAt ? j.createdAt.toDate().toLocaleString("pt-BR") : "agora"}
                  </Link>
                </td>
                {user?.role === "master" && <td className="p-2">{j.uploaderEmail}</td>}
                <td className="p-2">{j.domains.length}</td>
                <td className="p-2">{STATUS_LABEL[j.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
