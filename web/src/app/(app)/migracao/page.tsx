"use client";

import { collection, doc, getCountFromServer, limit, onSnapshot, orderBy, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState } from "react";
import type { HubspotImport } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { RequireMaster } from "@/components/RequireMaster";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

const STATUS_LABEL: Record<HubspotImport["status"], string> = {
  queued: "Na fila",
  running: "Em andamento",
  done: "Concluída",
  failed: "Falhou",
};
const MODE_LABEL: Record<HubspotImport["mode"], string> = { full: "Completa", incremental: "Incremental" };

type ImportRow = HubspotImport & { id: string };
const fmt = (t: { toDate(): Date } | null | undefined) => (t ? t.toDate().toLocaleString("pt-BR") : "—");

function Migracao() {
  const [imports, setImports] = useState<ImportRow[]>([]);
  const [lastSync, setLastSync] = useState<{ toDate(): Date } | null>(null);
  const [inSequence, setInSequence] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const db = getDb();
    const onErr = (e: unknown) => setError(errorMessage(e));
    const offImports = onSnapshot(
      query(collection(db, "hubspotImports"), orderBy("createdAt", "desc"), limit(20)),
      (snap) => setImports(snap.docs.map((d) => ({ ...(d.data() as HubspotImport), id: d.id }))),
      onErr,
    );
    const offSync = onSnapshot(
      doc(db, "system", "hubspotSync"),
      (s) => setLastSync(s.exists() ? (s.data().lastSyncAt ?? null) : null),
      onErr,
    );
    return () => {
      offImports();
      offSync();
    };
  }, []);

  // Recount whenever an import changes status (imports and the daily sync move this number).
  const latestStatus = imports[0]?.status;
  useEffect(() => {
    let cancelled = false;
    getCountFromServer(query(collection(getDb(), "contacts"), where("cadenceBlocked", "==", "hubspot_sequence")))
      .then((r) => {
        if (!cancelled) setInSequence(r.data().count);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [latestStatus, lastSync]);

  const start = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await httpsCallable(getFirebaseFunctions(), "startHubspotImport")();
      setMessage("Importação iniciada.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <h1 className="text-xl font-semibold">Migração HubSpot</h1>
      <div>
        <button type="button" disabled={busy} onClick={() => void start()} className="rounded bg-black px-4 py-2 text-sm text-white disabled:opacity-50">
          Importar do HubSpot
        </button>
      </div>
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
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div className="rounded border p-3">
          <dt className="text-zinc-500">Última sincronização</dt>
          <dd className="text-lg font-semibold">{fmt(lastSync)}</dd>
        </div>
        <div className="rounded border p-3">
          <dt className="text-zinc-500">Contatos ainda em sequência no HubSpot</dt>
          <dd className="text-lg font-semibold">{inSequence === null ? "…" : inSequence}</dd>
        </div>
      </dl>
      <h2 className="font-medium">Histórico de importações</h2>
      {imports.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhuma importação ainda.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="p-2">Início</th>
              <th className="p-2">Tipo</th>
              <th className="p-2">Status</th>
              <th className="p-2">Empresas</th>
              <th className="p-2">Contatos</th>
              <th className="p-2">Negócios</th>
              <th className="p-2">Não contatar</th>
              <th className="p-2">Ignorados</th>
            </tr>
          </thead>
          <tbody>
            {imports.map((i) => (
              <tr key={i.id} className="border-b align-top">
                <td className="p-2">{fmt(i.startedAt ?? i.createdAt)}</td>
                <td className="p-2">{MODE_LABEL[i.mode]}</td>
                <td className="p-2">
                  {STATUS_LABEL[i.status]}
                  {i.error && <div className="text-xs text-red-700">{i.error}</div>}
                </td>
                <td className="p-2">{i.counts?.companies ?? "—"}</td>
                <td className="p-2">{i.counts?.contacts ?? "—"}</td>
                <td className="p-2">{i.counts?.deals ?? "—"}</td>
                <td className="p-2">{i.counts?.dnc ?? "—"}</td>
                <td className="p-2">{i.counts?.skipped ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function MigracaoPage() {
  return (
    <RequireMaster>
      <Migracao />
    </RequireMaster>
  );
}
