"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { collection, getCountFromServer, getDocs, query, where } from "firebase/firestore";
import type { Company } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb } from "@/lib/firebase";
import { fetchCompanies } from "@/lib/queries";

const SOURCE_LABEL: Record<string, string> = {
  apollo_auto: "Apollo",
  domain_list: "Lista de domínios",
  hubspot: "HubSpot",
};

export default function EmpresasPage() {
  const { user } = useAuth();
  const isMaster = user?.role === "master";
  const [owner, setOwner] = useState<string>("mine");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  // Result of the last finished fetch, tagged with the filter it answers: while the current
  // filter has no result yet the page is loading (no setState in the effect body).
  const [result, setResult] = useState<{ key: string; companies: Company[]; error: string | null } | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [sdrs, setSdrs] = useState<{ email: string; name: string }[]>([]);
  const key = JSON.stringify([user?.email ?? "", owner, search]);
  const loading = result?.key !== key;
  const companies = loading ? [] : result.companies;
  const error = loading ? null : result.error;

  // Debounce the search box.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Only the master can list `users` (security rules).
  useEffect(() => {
    if (!isMaster) return;
    let cancelled = false;
    getDocs(collection(getDb(), "users"))
      .then((snap) => {
        if (cancelled) return;
        setSdrs(snap.docs.map((d) => ({ email: d.id, name: (d.data().name as string) || d.id })));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isMaster]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    fetchCompanies({ owner, search }, user.email)
      .then(async (list) => {
        if (cancelled) return;
        setResult({ key, companies: list, error: null });
        const entries = await Promise.all(
          list.map(async (c) => {
            try {
              const r = await getCountFromServer(
                query(collection(getDb(), "contacts"), where("companyDomain", "==", c.domain)),
              );
              return [c.domain, r.data().count] as const;
            } catch {
              return [c.domain, -1] as const;
            }
          }),
        );
        if (!cancelled) setCounts(Object.fromEntries(entries));
      })
      .catch((e) => {
        if (cancelled) return;
        setResult({ key, companies: [], error: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [user, owner, search, key]);

  const ownerName = (email: string | null) =>
    email ? (sdrs.find((s) => s.email === email)?.name ?? email) : "Sem dono (rodízio)";

  const countCell = (domain: string) => {
    const n = counts[domain];
    return n === undefined ? "…" : n < 0 ? "-" : n;
  };

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Empresas</h1>
      <div className="flex flex-wrap gap-3">
        <select
          aria-label="Filtro de dono"
          value={owner}
          onChange={(e) => setOwner(e.target.value)}
          className="rounded border px-3 py-2 text-sm"
        >
          <option value="mine">Minhas empresas</option>
          <option value="all">Todas</option>
          {isMaster &&
            sdrs.map((s) => (
              <option key={s.email} value={s.email}>
                {s.name}
              </option>
            ))}
        </select>
        <input
          type="search"
          aria-label="Buscar empresa"
          placeholder="Buscar por nome ou domínio"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          className="w-72 rounded border px-3 py-2 text-sm"
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {loading ? (
        <p className="text-sm text-zinc-500">Carregando...</p>
      ) : companies.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhuma empresa encontrada.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="p-2">Empresa</th>
              <th className="p-2">Domínio</th>
              <th className="p-2">Dono</th>
              <th className="p-2">Contatos</th>
              <th className="p-2">Origem</th>
            </tr>
          </thead>
          <tbody>
            {companies.map((c) => (
              <tr key={c.domain} className="border-b">
                <td className="p-2">
                  <Link href={`/empresas/${encodeURIComponent(c.domain)}`} className="text-blue-700 hover:underline">
                    {c.name || c.domain}
                  </Link>
                </td>
                <td className="p-2">{c.domain}</td>
                <td className="p-2">{ownerName(c.ownerEmail)}</td>
                <td className="p-2">{countCell(c.domain)}</td>
                <td className="p-2">{SOURCE_LABEL[c.source] ?? c.source}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
