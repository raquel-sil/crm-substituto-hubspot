"use client";

import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { collection, doc, getDoc, getDocs, limit, orderBy, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import type { ActivityHistory, Company, Contact, Deal, Interaction } from "@crm/shared";
import { EnrollmentPanel, type PanelCadence } from "@/components/EnrollmentPanel";
import { ContactName } from "@/components/LeadLabel";
import { BLOCK_REASON_LABEL, errorMessage, formatAt, INTERACTION_CHANNEL_LABEL } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

type WithId<T> = T & { id: string };
type HistoryItem = WithId<ActivityHistory> & { contactName: string };

const HISTORY_LABEL: Record<string, string> = { note: "Nota", email: "E-mail", call: "Ligação", meeting: "Reunião" };

export default function EmpresaDetailPage() {
  const params = useParams<{ domain: string }>();
  const domain = decodeURIComponent(String(params.domain)).toLowerCase();
  const { user } = useAuth();
  const isMaster = user?.role === "master";

  const [company, setCompany] = useState<Company | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [contacts, setContacts] = useState<WithId<Contact>[]>([]);
  const [deals, setDeals] = useState<WithId<Deal>[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [interactions, setInteractions] = useState<WithId<Interaction>[]>([]);
  const [cadences, setCadences] = useState<PanelCadence[]>([]);
  const [interactionsError, setInteractionsError] = useState<string | null>(null);
  const [cadencesError, setCadencesError] = useState<string | null>(null);
  const [sdrs, setSdrs] = useState<{ email: string; name: string; active: boolean }[]>([]);
  const [newOwner, setNewOwner] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const db = getDb();
        const cSnap = await getDoc(doc(db, "companies", domain));
        if (cancelled) return;
        if (!cSnap.exists()) {
          setNotFound(true);
          return;
        }
        setCompany({ ...(cSnap.data() as Company), domain });
        // Secondary data: a failure here (e.g. a missing index) must not take the core data down.
        const secondary = Promise.allSettled([
          getDocs(
            query(collection(db, "interactions"), where("companyDomain", "==", domain), orderBy("at", "desc"), limit(20)),
          ),
          getDocs(query(collection(db, "cadences"), where("status", "==", "active"))),
        ]);
        const [ctSnap, dSnap] = await Promise.all([
          getDocs(query(collection(db, "contacts"), where("companyDomain", "==", domain))),
          getDocs(query(collection(db, "deals"), where("companyDomain", "==", domain))),
        ]);
        const cts = ctSnap.docs.map((d) => ({ ...(d.data() as Contact), id: d.id }));
        const hist = (
          await Promise.all(
            cts.map(async (c) => {
              const h = await getDocs(
                query(collection(db, "contacts", c.id, "history"), orderBy("occurredAt", "desc"), limit(30)),
              );
              return h.docs.map((x) => ({
                ...(x.data() as ActivityHistory),
                id: `${c.id}/${x.id}`,
                contactName: `${c.firstName} ${c.lastName}`.trim(),
              }));
            }),
          )
        )
          .flat()
          .sort((a, b) => b.occurredAt.seconds - a.occurredAt.seconds);
        if (cancelled) return;
        setContacts(cts);
        setDeals(dSnap.docs.map((d) => ({ ...(d.data() as Deal), id: d.id })));
        setHistory(hist);
        const [iRes, cadRes] = await secondary;
        if (cancelled) return;
        if (iRes.status === "fulfilled") {
          setInteractions(iRes.value.docs.map((d) => ({ ...(d.data() as Interaction), id: d.id })));
          setInteractionsError(null);
        } else {
          setInteractionsError("Não foi possível carregar as interações.");
        }
        if (cadRes.status === "fulfilled") {
          setCadences(cadRes.value.docs.map((d) => ({ id: d.id, name: String(d.data().name ?? d.id) })));
          setCadencesError(null);
        } else {
          setCadencesError("Não foi possível carregar as cadências.");
        }
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [domain, reload]);

  useEffect(() => {
    if (!isMaster) return;
    getDocs(collection(getDb(), "users"))
      .then((snap) =>
        setSdrs(
          snap.docs.map((d) => ({
            email: d.id,
            name: (d.data().name as string) || d.id,
            active: d.data().active === true,
          })),
        ),
      )
      .catch(() => undefined);
  }, [isMaster]);

  async function callAdmin(name: string, payload: object) {
    setBusy(true);
    setError(null);
    try {
      await httpsCallable(getFirebaseFunctions(), name)(payload);
      setReload((n) => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function doNotContact(c: WithId<Contact>) {
    if (!window.confirm(`Marcar ${c.firstName} ${c.lastName} como "Não contatar"?`)) return;
    void callAdmin("addDoNotContact", {
      email: c.email ?? undefined,
      linkedinUrl: c.linkedinSlug ? `https://www.linkedin.com/in/${c.linkedinSlug}` : undefined,
      reason: "negativa",
    });
  }

  if (notFound) return <p className="text-sm text-red-700">Empresa não encontrada.</p>;
  if (!company) {
    return error ? (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    ) : (
      <p className="text-sm text-zinc-500">Carregando...</p>
    );
  }

  const ownerLabel = company.ownerEmail
    ? (sdrs.find((s) => s.email === company.ownerEmail)?.name ?? company.ownerEmail)
    : "Sem dono (rodízio)";

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-semibold">{company.name || company.domain}</h1>
        <p className="text-sm text-zinc-600">{company.domain}</p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}

      <section className="flex flex-col gap-1 text-sm">
        <h2 className="font-semibold">Dados da empresa</h2>
        <p>Dono: {ownerLabel}</p>
        <p>Origem: {company.source}</p>
        <p>Contatos: {contacts.length}</p>
        <p>Negócios em aberto: {company.openDealCount}</p>
        {company.allContactsDisqualified && <p>Todos os contatos desqualificados</p>}
        {isMaster && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <select
              aria-label="Novo responsável"
              value={newOwner}
              onChange={(e) => setNewOwner(e.target.value)}
              className="rounded border px-3 py-2"
            >
              <option value="">Selecione o responsável</option>
              {sdrs
                .filter((s) => s.active)
                .map((s) => (
                  <option key={s.email} value={s.email}>
                    {s.name}
                  </option>
                ))}
            </select>
            <button
              type="button"
              disabled={busy || !newOwner}
              onClick={() => void callAdmin("reassignCompany", { domain, newOwnerEmail: newOwner })}
              className="rounded border px-3 py-2 disabled:opacity-50"
            >
              Reatribuir
            </button>
            <button
              type="button"
              disabled={busy || company.ownerEmail === null}
              onClick={() => void callAdmin("reassignCompany", { domain, newOwnerEmail: null })}
              className="rounded border px-3 py-2 disabled:opacity-50"
            >
              Liberar para o rodízio
            </button>
          </div>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Contatos</h2>
        {cadencesError && <p className="mb-2 text-xs text-red-700">{cadencesError}</p>}
        {contacts.length === 0 ? (
          <p className="text-sm text-zinc-500">Nenhum contato.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b">
                <th className="p-2">Nome</th>
                <th className="p-2">Cargo</th>
                <th className="p-2">E-mail</th>
                <th className="p-2">Telefone</th>
                <th className="p-2">LinkedIn</th>
                <th className="p-2">Cadência</th>
                <th className="p-2">Situação</th>
                <th className="p-2">Motivo de bloqueio</th>
                {isMaster && <th className="p-2" />}
              </tr>
            </thead>
            <tbody>
              {contacts.map((c) => (
                <tr key={c.id} className="border-b">
                  <td className="p-2">{`${c.firstName} ${c.lastName}`.trim()}</td>
                  <td className="p-2">{c.title}</td>
                  <td className="p-2">{c.email ?? "-"}</td>
                  <td className="p-2">{c.phone ?? "-"}</td>
                  <td className="p-2">
                    {c.linkedinSlug ? (
                      <a
                        href={`https://www.linkedin.com/in/${c.linkedinSlug}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-blue-700 hover:underline"
                      >
                        Perfil
                      </a>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className="p-2">
                    <EnrollmentPanel
                      contact={c}
                      cadences={cadences}
                      onChanged={() => setReload((n) => n + 1)}
                    />
                  </td>
                  <td className="p-2">{c.status === "desqualificado" ? "Desqualificado" : "Novo"}</td>
                  <td className="p-2">{c.cadenceBlocked ? BLOCK_REASON_LABEL[c.cadenceBlocked] : "-"}</td>
                  {isMaster && (
                    <td className="p-2">
                      <button
                        type="button"
                        disabled={busy || c.cadenceBlocked === "nao_contatar" || (!c.email && !c.linkedinSlug)}
                        onClick={() => doNotContact(c)}
                        className="rounded border px-2 py-1 disabled:opacity-50"
                      >
                        Não contatar
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Interações</h2>
        {interactionsError && (
          <p role="alert" className="text-sm text-red-700">
            {interactionsError}
          </p>
        )}
        {interactions.length === 0 && !interactionsError ? (
          <p className="text-sm text-zinc-500">Nenhuma interação.</p>
        ) : (
          <ul className="text-sm">
            {interactions.map((i) => (
              <li key={i.id} className="border-b p-2">
                <span className="text-zinc-500">
                  {formatAt(i.at)} - {INTERACTION_CHANNEL_LABEL[i.channel]} - <ContactName contactId={i.contactId} />
                </span>
                <p>{i.description}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Negócios importados</h2>
        {deals.length === 0 ? (
          <p className="text-sm text-zinc-500">Nenhum negócio importado.</p>
        ) : (
          <ul className="text-sm">
            {deals.map((d) => (
              <li key={d.id} className="border-b p-2">
                {d.name} - {d.hubspotStage}
                {d.amount !== null && ` - ${d.amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}`}
                {d.ownerEmail && ` - ${d.ownerEmail}`}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold">Histórico do HubSpot</h2>
        {history.length === 0 ? (
          <p className="text-sm text-zinc-500">Sem histórico.</p>
        ) : (
          <ul className="text-sm">
            {history.map((h) => (
              <li key={h.id} className="border-b p-2">
                <span className="text-zinc-500">
                  {h.occurredAt.toDate().toLocaleDateString("pt-BR")} - {HISTORY_LABEL[h.type] ?? h.type} -{" "}
                  {h.contactName}
                </span>
                <p className="whitespace-pre-wrap">{h.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
