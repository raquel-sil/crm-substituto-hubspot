"use client";

import { collection, doc, onSnapshot, orderBy, query } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState } from "react";
import { mergeSettings, type Settings, type UnipileAccount, type UserDoc } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { RequireMaster } from "@/components/RequireMaster";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

const STATUS_LABEL: Record<UnipileAccount["status"], string> = {
  ok: "Conectada",
  disconnected: "Desconectada",
  connecting: "Conectando...",
};
const STATUS_RANK: Record<UnipileAccount["status"], number> = { ok: 0, connecting: 1, disconnected: 2 };

/** Best status among the owner's accounts of one kind (a connected one wins). */
function kindStatus(accounts: UnipileAccount[], owner: string, kind: "linkedin" | "email"): UnipileAccount["status"] | null {
  const mine = accounts.filter((a) => a.ownerEmail === owner && (a.provider === "LINKEDIN") === (kind === "linkedin"));
  if (mine.length === 0) return null;
  return mine.map((a) => a.status).sort((a, b) => STATUS_RANK[a] - STATUS_RANK[b])[0];
}

type SdrPatch = { active?: boolean; inRotation?: boolean; rotationWeight?: number; maxActiveLeads?: number };

function Equipe() {
  const [users, setUsers] = useState<UserDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<UnipileAccount[]>([]);
  const [cap, setCap] = useState<number>(mergeSettings(undefined).unipileAccountCap);

  useEffect(() => {
    const unsubAccounts = onSnapshot(
      collection(getDb(), "unipileAccounts"),
      (snap) => setAccounts(snap.docs.map((d) => d.data() as UnipileAccount)),
      (e) => setError(errorMessage(e)),
    );
    const unsubSettings = onSnapshot(
      doc(getDb(), "config", "settings"),
      (snap) => setCap(mergeSettings(snap.exists() ? (snap.data() as Partial<Settings>) : undefined).unipileAccountCap),
      (e) => setError(errorMessage(e)),
    );
    return () => {
      unsubAccounts();
      unsubSettings();
    };
  }, []);

  useEffect(() => {
    return onSnapshot(
      query(collection(getDb(), "users"), orderBy("name")),
      (snap) => {
        setUsers(snap.docs.map((d) => ({ ...(d.data() as UserDoc), email: d.id })));
        setLoading(false);
      },
      (e) => {
        setError(errorMessage(e));
        setLoading(false);
      },
    );
  }, []);

  const update = async (email: string, patch: SdrPatch) => {
    setSaving(email);
    setError(null);
    try {
      await httpsCallable(getFirebaseFunctions(), "updateSdr")({ email, ...patch });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(null);
    }
  };

  // Integer inputs commit on blur; invalid or unchanged values are ignored (the key resets the field).
  const intInput = (u: UserDoc, field: "rotationWeight" | "maxActiveLeads", label: string, min: number, max?: number) => (
    <input
      key={`${u.email}-${field}-${u[field]}`}
      type="number"
      aria-label={`${label} de ${u.name || u.email}`}
      min={min}
      max={max}
      defaultValue={u[field]}
      disabled={saving === u.email}
      className="w-20 rounded border px-2 py-1"
      onBlur={(e) => {
        const n = Number(e.target.value);
        if (e.target.value.trim() === "" || !Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
          setError(`${label}: informe um inteiro de ${min}${max !== undefined ? ` a ${max}` : " em diante"}.`);
          e.target.value = String(u[field]);
          return;
        }
        if (n !== u[field]) void update(u.email, { [field]: n });
      }}
    />
  );

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-xl font-semibold">Equipe</h1>
      <p className="text-sm">{`Contas Unipile em uso: ${accounts.filter((a) => a.status !== "disconnected").length} de ${cap}`}</p>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {loading ? (
        <p className="text-sm text-zinc-500">Carregando...</p>
      ) : users.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhum SDR cadastrado.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b">
              <th className="p-2">SDR</th>
              <th className="p-2">Ativo</th>
              <th className="p-2">No rodízio</th>
              <th className="p-2">Peso (1 a 10)</th>
              <th className="p-2">Limite de leads ativos</th>
              <th className="p-2">Leads ativos</th>
              <th className="p-2">LinkedIn</th>
              <th className="p-2">E-mail</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.email} className="border-b">
                <td className="p-2">
                  {u.name || u.email}
                  <div className="text-xs text-zinc-500">{u.email}</div>
                </td>
                <td className="p-2">
                  <input
                    type="checkbox"
                    aria-label={`Ativo: ${u.name || u.email}`}
                    checked={u.active}
                    disabled={saving === u.email}
                    onChange={(e) => void update(u.email, { active: e.target.checked })}
                  />
                </td>
                <td className="p-2">
                  <input
                    type="checkbox"
                    aria-label={`No rodízio: ${u.name || u.email}`}
                    checked={u.inRotation}
                    disabled={saving === u.email}
                    onChange={(e) => void update(u.email, { inRotation: e.target.checked })}
                  />
                </td>
                <td className="p-2">{intInput(u, "rotationWeight", "Peso", 1, 10)}</td>
                <td className="p-2">{intInput(u, "maxActiveLeads", "Limite de leads ativos", 1)}</td>
                <td className="p-2">{u.activeLeadCount}</td>
                {(["linkedin", "email"] as const).map((kind) => {
                  const st = kindStatus(accounts, u.email, kind);
                  return (
                    <td key={kind} className={`p-2 ${st === "ok" ? "text-green-700" : st === null ? "text-zinc-500" : "text-red-700"}`}>
                      {st ? STATUS_LABEL[st] : "Não conectada"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function EquipePage() {
  return (
    <RequireMaster>
      <Equipe />
    </RequireMaster>
  );
}
