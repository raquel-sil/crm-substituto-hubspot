"use client";

import { collection, onSnapshot, query, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState } from "react";
import type { UnipileAccount } from "@crm/shared";
import { errorMessage } from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

const PROVIDER_LABEL: Record<UnipileAccount["provider"], string> = {
  LINKEDIN: "LinkedIn",
  GOOGLE: "E-mail (Google)",
  OUTLOOK: "E-mail (Outlook)",
  MAIL: "E-mail",
};
const STATUS_LABEL: Record<UnipileAccount["status"], string> = {
  ok: "Conectada",
  disconnected: "Desconectada",
  connecting: "Conectando...",
};

export default function MinhasContas() {
  const { user } = useAuth();
  const [accounts, setAccounts] = useState<UnipileAccount[]>([]);
  const [busy, setBusy] = useState(false);
  // The wizard redirects back with ?conectado=1 or ?erro=1.
  const [flag] = useState(() => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search)));
  const [error, setError] = useState<string | null>(
    flag?.get("erro") ? "Não foi possível conectar a conta. Tente novamente." : null,
  );
  const notice = flag?.get("conectado") ? "Conta conectada com sucesso." : null;

  const email = user?.email;
  useEffect(() => {
    if (!email) return;
    return onSnapshot(
      query(collection(getDb(), "unipileAccounts"), where("ownerEmail", "==", email)),
      (snap) => setAccounts(snap.docs.map((d) => d.data() as UnipileAccount)),
      (e) => setError(errorMessage(e)),
    );
  }, [email]);

  const connect = async (provider: "LINKEDIN" | "EMAIL", reconnectAccountId?: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await httpsCallable<unknown, { url: string }>(getFirebaseFunctions(), "createConnectLink")({
        provider,
        reconnectAccountId,
        returnUrl: window.location.origin,
      });
      window.location.assign(r.data.url);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-xl font-semibold">Minhas contas</h1>
      <p className="text-sm text-zinc-600">
        Conecte seu LinkedIn e seu e-mail para que as cadências possam enviar mensagens por você.
      </p>
      {notice && (
        <p role="status" className="text-sm text-green-700">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => connect("LINKEDIN")}
          className="rounded bg-black px-3 py-2 text-sm text-white disabled:opacity-50"
        >
          Conectar LinkedIn
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => connect("EMAIL")}
          className="rounded bg-black px-3 py-2 text-sm text-white disabled:opacity-50"
        >
          Conectar e-mail
        </button>
      </div>
      {accounts.length === 0 ? (
        <p className="text-sm text-zinc-500">Nenhuma conta conectada.</p>
      ) : (
        <ul className="divide-y rounded border">
          {accounts.map((a) => (
            <li key={a.accountId} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span>
                <span className="font-medium">{PROVIDER_LABEL[a.provider]}</span>
                {a.displayName ? <span className="text-zinc-500"> · {a.displayName}</span> : null}
              </span>
              <span className="flex items-center gap-3">
                <span className={a.status === "ok" ? "text-green-700" : a.status === "connecting" ? "text-zinc-600" : "text-red-700"}>
                  {STATUS_LABEL[a.status]}
                </span>
                {a.status === "disconnected" && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => connect(a.provider === "LINKEDIN" ? "LINKEDIN" : "EMAIL", a.accountId)}
                    className="rounded border px-2 py-1 disabled:opacity-50"
                  >
                    Reconectar
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
