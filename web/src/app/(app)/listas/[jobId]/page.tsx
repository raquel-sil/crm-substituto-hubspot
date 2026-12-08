"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { doc, onSnapshot } from "firebase/firestore";
import { useEffect, useState } from "react";
import type { DomainJob } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { getDb } from "@/lib/firebase";

const STATUS_LABEL: Record<DomainJob["status"], string> = {
  queued: "Na fila",
  running: "Processando",
  done: "Concluída",
  stopped_budget: "Parada: orçamento de créditos do mês esgotado",
};

export default function JobPage() {
  const { jobId } = useParams<{ jobId: string }>();
  const [job, setJob] = useState<DomainJob | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    return onSnapshot(
      doc(getDb(), "domainJobs", String(jobId)),
      (snap) => {
        setMissing(!snap.exists());
        setJob(snap.exists() ? (snap.data() as DomainJob) : null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [jobId]);

  if (error)
    return (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    );
  if (missing) return <p className="text-sm text-zinc-500">Lista não encontrada.</p>;
  if (!job) return <p className="text-sm text-zinc-500">Carregando...</p>;

  const results = job.results ?? {};
  const doneCount = job.domains.filter((d) => {
    const r = results[d];
    return r && (r.error === null || r.final === true);
  }).length;
  const totalCreated = job.domains.reduce((n, d) => n + (results[d]?.created ?? 0), 0);

  return (
    <div className="flex flex-col gap-4">
      <Link href="/listas" className="text-sm text-blue-700 hover:underline">
        Voltar para listas
      </Link>
      <h1 className="text-xl font-semibold">Lista de domínios</h1>
      <p className="text-sm">
        {STATUS_LABEL[job.status]} · {doneCount} de {job.domains.length} domínios processados · {totalCreated} contatos
        criados
      </p>
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b">
            <th className="p-2">Domínio</th>
            <th className="p-2">Criados</th>
            <th className="p-2">Ignorados</th>
            <th className="p-2">Observação</th>
          </tr>
        </thead>
        <tbody>
          {job.domains.map((d) => {
            const r = results[d];
            return (
              <tr key={d} className="border-b">
                <td className="p-2">{d}</td>
                {r ? (
                  <>
                    <td className="p-2">{r.created}</td>
                    <td className="p-2">{r.skipped}</td>
                    <td className="p-2">
                      {r.previousOwnerEmail && <span>Já era de {r.previousOwnerEmail}</span>}
                      {r.error !== null && (
                        <span className="text-red-700">
                          {r.final ? "Falhou: " : "Nova tentativa em breve: "}
                          {r.error}
                        </span>
                      )}
                    </td>
                  </>
                ) : (
                  <td className="p-2 text-zinc-500" colSpan={3}>
                    Aguardando
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {job.invalid.length > 0 && (
        <p className="text-sm text-zinc-600">Entradas inválidas ignoradas: {job.invalid.join(", ")}</p>
      )}
    </div>
  );
}
