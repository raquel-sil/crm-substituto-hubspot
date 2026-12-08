"use client";

import { collection, doc, getCountFromServer, onSnapshot, query, where, Timestamp } from "firebase/firestore";
import { useEffect, useState } from "react";
import { mergeSettings, type CreditUsage, type Settings } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { RequireMaster } from "@/components/RequireMaster";
import { getDb } from "@/lib/firebase";
import { monthKey, monthStart } from "@/lib/month";

function Creditos() {
  const [month] = useState(() => monthKey());
  const [usage, setUsage] = useState<CreditUsage | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [leads, setLeads] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const db = getDb();
    const onErr = (e: unknown) => setError(errorMessage(e));
    const offUsage = onSnapshot(
      doc(db, "creditUsage", month),
      (s) => setUsage(s.exists() ? (s.data() as CreditUsage) : null),
      onErr,
    );
    const offSettings = onSnapshot(
      doc(db, "config", "settings"),
      (s) => setSettings(mergeSettings(s.exists() ? (s.data() as Partial<Settings>) : undefined)),
      onErr,
    );
    return () => {
      offUsage();
      offSettings();
    };
  }, [month]);

  // Leads created this month by Apollo-backed sources (auto search + domain lists).
  // Needs composite index contacts(source, createdAt).
  const emailSpent = usage?.emailSpent ?? 0;
  const phoneSpent = usage?.phoneSpent ?? 0;
  const spent = emailSpent + phoneSpent;
  useEffect(() => {
    let cancelled = false;
    getCountFromServer(
      query(
        collection(getDb(), "contacts"),
        where("source", "in", ["apollo_auto", "domain_list"]),
        where("createdAt", ">=", Timestamp.fromDate(monthStart())),
      ),
    )
      .then((r) => {
        if (!cancelled) setLeads(r.data().count);
      })
      .catch((e) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
    // Re-count when spending changes: a new lead usually means new spend.
  }, [spent]);

  if (!settings) {
    return error ? (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    ) : (
      <p className="text-sm text-zinc-500">Carregando...</p>
    );
  }

  const cap = settings.monthlyCreditCap;
  const pct = cap > 0 ? Math.min(100, (spent / cap) * 100) : 0;
  const warnPct = settings.creditWarnRatio * 100;
  const emailBudget = cap - settings.phoneReserve;
  const avg = leads && leads > 0 ? (spent / leads).toFixed(2).replace(".", ",") : "—";
  const over = cap > 0 && spent >= cap * settings.creditWarnRatio;

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <h1 className="text-xl font-semibold">Créditos de {month}</h1>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <dl className="grid grid-cols-3 gap-3 text-sm">
        <div className="rounded border p-3">
          <dt className="text-zinc-500">E-mail</dt>
          <dd className="text-lg font-semibold">{emailSpent}</dd>
        </div>
        <div className="rounded border p-3">
          <dt className="text-zinc-500">Telefone</dt>
          <dd className="text-lg font-semibold">{phoneSpent}</dd>
        </div>
        <div className="rounded border p-3">
          <dt className="text-zinc-500">Total</dt>
          <dd className="text-lg font-semibold">{spent}</dd>
        </div>
      </dl>
      <div className="flex flex-col gap-1 text-sm">
        <div className="relative h-4 w-full rounded bg-zinc-200" role="progressbar" aria-label="Gasto do mês" aria-valuemin={0} aria-valuemax={cap} aria-valuenow={spent}>
          <div className={`h-4 rounded ${over ? "bg-red-600" : "bg-blue-600"}`} style={{ width: `${pct}%` }} />
          <div
            data-testid="warn-mark"
            title={`${Math.round(warnPct)}% do teto`}
            className="absolute top-0 h-4 w-0.5 bg-black"
            style={{ left: `${warnPct}%` }}
          />
        </div>
        <p>
          {spent} de {cap} créditos ({Math.round(pct)}%) · alerta em {Math.round(warnPct)}% ({Math.round(cap * settings.creditWarnRatio)})
        </p>
        <p className="text-zinc-600">
          Reserva de telefone: {settings.phoneReserve} créditos (e-mail usa até {emailBudget}).
        </p>
      </div>
      <div className="rounded border p-3 text-sm">
        <p className="text-zinc-500">Custo médio por lead criado no mês</p>
        <p className="text-lg font-semibold">{avg}</p>
        <p className="text-xs text-zinc-500">
          {leads === null ? "Calculando..." : `${leads} contatos criados via Apollo (busca automática e listas de domínios)`}
        </p>
      </div>
    </div>
  );
}

export default function CreditosPage() {
  return (
    <RequireMaster>
      <Creditos />
    </RequireMaster>
  );
}
