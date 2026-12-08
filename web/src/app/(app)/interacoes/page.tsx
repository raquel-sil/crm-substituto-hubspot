"use client";

import { collection, limit, onSnapshot, orderBy, query, where, type QueryConstraint } from "firebase/firestore";
import { useEffect, useState } from "react";
import type { Interaction } from "@crm/shared";
import { CompanyName, ContactName } from "@/components/LeadLabel";
import { errorMessage, formatAt, INTERACTION_CHANNEL_LABEL as CHANNEL_LABEL } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb } from "@/lib/firebase";

const PAGE_SIZE = 50;

type Row = { id: string; item: Interaction };

export default function InteracoesPage() {
  const { user } = useAuth();
  const [scope, setScope] = useState<"mine" | "all">("mine");
  const [channel, setChannel] = useState("");
  const [pageLimit, setPageLimit] = useState(PAGE_SIZE);
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);

  const email = user?.email;
  useEffect(() => {
    if (!email) return;
    const constraints: QueryConstraint[] = [];
    if (scope === "mine") constraints.push(where("ownerEmail", "==", email));
    if (channel) constraints.push(where("channel", "==", channel));
    constraints.push(orderBy("at", "desc"), limit(pageLimit));
    return onSnapshot(
      query(collection(getDb(), "interactions"), ...constraints),
      (snap) => {
        setError(null);
        setRows(snap.docs.map((d) => ({ id: d.id, item: d.data() as Interaction })));
      },
      (e) => setError(errorMessage(e)),
    );
  }, [email, scope, channel, pageLimit]);

  const changeScope = (s: "mine" | "all") => {
    setScope(s);
    setPageLimit(PAGE_SIZE);
  };

  return (
    <div className="max-w-4xl space-y-4">
      <h1 className="text-xl font-semibold">Interações</h1>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-1">
          <input type="radio" name="scope" checked={scope === "mine"} onChange={() => changeScope("mine")} />
          Meus leads
        </label>
        <label className="flex items-center gap-1">
          <input type="radio" name="scope" checked={scope === "all"} onChange={() => changeScope("all")} />
          Todos
        </label>
        <label className="flex items-center gap-2">
          Canal
          <select
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value);
              setPageLimit(PAGE_SIZE);
            }}
            className="rounded border px-2 py-1"
          >
            <option value="">Todos os canais</option>
            {Object.entries(CHANNEL_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {rows.length === 0 && !error ? (
        <p className="text-sm text-zinc-500">Nenhuma interação encontrada.</p>
      ) : (
        <ul className="divide-y rounded border">
          {rows.map(({ id, item }) => {
            const gray = item.weak || item.suspectedBot;
            return (
              <li key={id} className={`px-3 py-2 text-sm ${gray ? "text-zinc-400" : ""}`}>
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <span className="tabular-nums">{formatAt(item.at)}</span>
                  <span className="font-medium">
                    <ContactName contactId={item.contactId} />
                  </span>
                  <CompanyName domain={item.companyDomain} />
                  <span className="text-xs">{CHANNEL_LABEL[item.channel]}</span>
                </div>
                <div>
                  {item.description}
                  {item.suspectedBot && " (possível clique automático)"}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length >= pageLimit && (
        <button
          type="button"
          onClick={() => setPageLimit((n) => n + PAGE_SIZE)}
          className="rounded border px-3 py-2 text-sm"
        >
          Carregar mais
        </button>
      )}
    </div>
  );
}
