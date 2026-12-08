"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import type { Cadence, CadenceStep, CadenceVersion } from "@crm/shared";
import { CadenceEditor } from "@/components/CadenceEditor";
import { errorMessage } from "@/components/labels";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

interface Loaded {
  cadence: Cadence;
  steps: CadenceStep[];
}

export default function CadenciaPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const isNew = id === "nova";
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0); // bump to reload after a save

  useEffect(() => {
    if (isNew) return;
    let cancelled = false;
    (async () => {
      try {
        const db = getDb();
        const c = await getDoc(doc(db, "cadences", id));
        if (cancelled) return;
        if (!c.exists()) {
          setNotFound(true);
          return;
        }
        const cadence = c.data() as Cadence;
        const v = await getDoc(doc(db, "cadences", id, "versions", String(cadence.currentVersion)));
        if (cancelled) return;
        setLoaded({ cadence, steps: (v.data() as CadenceVersion | undefined)?.steps ?? [] });
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, isNew, version]);

  if (isNew) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-xl font-semibold">Nova cadência</h1>
        <CadenceEditor onSaved={(newId) => router.push(`/cadencias/${newId}`)} />
      </div>
    );
  }
  if (notFound) return <p className="text-sm text-red-700">Cadência não encontrada.</p>;
  if (!loaded) {
    return error ? (
      <p role="alert" className="text-sm text-red-700">
        {error}
      </p>
    ) : (
      <p className="text-sm text-zinc-500">Carregando...</p>
    );
  }

  const archive = async () => {
    setError(null);
    try {
      await httpsCallable(getFirebaseFunctions(), "archiveCadence")({ cadenceId: id });
      router.push("/cadencias");
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">
          {loaded.cadence.name} <span className="text-sm font-normal text-zinc-500">versão {loaded.cadence.currentVersion}</span>
        </h1>
        {loaded.cadence.status === "active" && (
          <button type="button" onClick={() => void archive()} className="rounded border px-3 py-2 text-sm hover:bg-black/5">
            Arquivar
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {loaded.cadence.status === "archived" && (
        <p className="text-sm text-zinc-500">Cadência arquivada: somente leitura.</p>
      )}
      {/* key remounts the editor with the freshly saved version */}
      <CadenceEditor
        key={loaded.cadence.currentVersion}
        cadenceId={id}
        readOnly={loaded.cadence.status === "archived"}
        initial={{ name: loaded.cadence.name, steps: loaded.steps }}
        onSaved={() => setVersion((n) => n + 1)}
      />
    </div>
  );
}
