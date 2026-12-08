"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { collection, doc, onSnapshot } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import type { Cadence } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

type Row = Cadence & { id: string };

export default function CadenciasPage() {
  const { user } = useAuth();
  const isMaster = user?.role === "master";
  const [rows, setRows] = useState<Row[] | null>(null);
  const [defaultId, setDefaultId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const off1 = onSnapshot(
      collection(getDb(), "cadences"),
      (snap) => setRows(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Cadence) }))),
      (e) => setError(errorMessage(e)),
    );
    const off2 = onSnapshot(
      doc(getDb(), "config", "settings"),
      (snap) => setDefaultId((snap.data()?.defaultCadenceId as string | null | undefined) ?? null),
      () => undefined,
    );
    return () => {
      off1();
      off2();
    };
  }, []);

  const call = async (name: string, data: unknown) => {
    setBusy(true);
    setError(null);
    try {
      await httpsCallable(getFirebaseFunctions(), name)(data);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sorted = [...(rows ?? [])].sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Cadências</h1>
        <Link href="/cadencias/nova" className="rounded bg-black px-3 py-2 text-sm text-white">
          Nova cadência
        </Link>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {rows === null ? (
        <p className="text-sm text-zinc-500">Carregando...</p>
      ) : sorted.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhuma cadência ainda.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {sorted.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3">
              <div className="flex flex-col">
                <Link href={`/cadencias/${c.id}`} className="font-medium underline">
                  {c.name}
                </Link>
                <span className="text-xs text-zinc-500">
                  Versão {c.currentVersion} · {c.createdBy}
                  {c.status === "archived" ? " · Arquivada" : ""}
                </span>
              </div>
              <div className="flex items-center gap-2 text-sm">
                {defaultId === c.id && <span className="rounded bg-green-100 px-2 py-1 text-green-800">Padrão do rodízio</span>}
                {isMaster && c.status === "active" && defaultId !== c.id && (
                  <button type="button" disabled={busy} onClick={() => void call("setDefaultCadence", { cadenceId: c.id })} className="rounded border px-2 py-1 hover:bg-black/5 disabled:opacity-50">
                    Definir como padrão
                  </button>
                )}
                {isMaster && defaultId === c.id && (
                  <button type="button" disabled={busy} onClick={() => void call("setDefaultCadence", { cadenceId: null })} className="rounded border px-2 py-1 hover:bg-black/5 disabled:opacity-50">
                    Remover padrão
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
