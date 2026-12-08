"use client";

import { doc, getDoc, onSnapshot } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { useEffect, useState } from "react";
import type { CadenceVersion, Contact, Enrollment } from "@crm/shared";
import {
  ENROLL_REFUSAL_LABEL,
  ENROLLMENT_STATUS_LABEL,
  errorMessage,
  PAUSE_REASON_LABEL,
} from "@/components/labels";
import { useAuth } from "@/lib/auth-context";
import { getDb, getFirebaseFunctions } from "@/lib/firebase";

export interface PanelCadence {
  id: string;
  name: string;
}

type PanelContact = Pick<Contact, "ownerEmail" | "activeEnrollmentId"> & { id: string };

const btn = "rounded border px-2 py-1 text-xs disabled:opacity-50";

/** Cadence state and controls of one contact (company page). `cadences` must be active ones only. */
export function EnrollmentPanel({
  contact,
  cadences,
  onChanged,
}: {
  contact: PanelContact;
  cadences: PanelCadence[];
  onChanged?: () => void;
}) {
  const { user } = useAuth();
  const canAct = !!user && (user.role === "master" || (!!contact.ownerEmail && contact.ownerEmail === user.email));
  const enrollmentId = contact.activeEnrollmentId;

  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enrollmentId) return;
    return onSnapshot(
      doc(getDb(), "enrollments", enrollmentId),
      (snap) => setEnrollment(snap.exists() ? (snap.data() as Enrollment) : null),
      (e) => setError(errorMessage(e)),
    );
  }, [enrollmentId]);

  const cadenceId = enrollment?.cadenceId;
  const version = enrollment?.version;
  useEffect(() => {
    if (!cadenceId || version === undefined) return;
    let live = true;
    getDoc(doc(getDb(), "cadences", cadenceId, "versions", String(version)))
      .then((s) => live && setTotal((s.data() as CadenceVersion | undefined)?.steps?.length ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [cadenceId, version]);

  const call = async (name: string, payload: object, verb: string) => {
    setBusy(true);
    setError(null);
    try {
      const r = await httpsCallable<unknown, { refused?: keyof typeof ENROLL_REFUSAL_LABEL }>(
        getFirebaseFunctions(),
        name,
      )(payload);
      const refused = r.data?.refused;
      if (refused) {
        setError(ENROLL_REFUSAL_LABEL[refused] ?? `Não foi possível ${verb} este contato.`);
        return;
      }
      setChoice("");
      onChanged?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const alert = error && (
    <p role="alert" className="text-xs text-red-700">
      {error}
    </p>
  );

  if (!enrollmentId || !enrollment) {
    if (!canAct) return enrollmentId ? <span className="text-xs text-zinc-500">Carregando...</span> : <span>-</span>;
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1">
          <select
            aria-label="Cadência"
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            className="rounded border px-2 py-1 text-xs"
          >
            <option value="">Escolha a cadência</option>
            {cadences.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={busy || !choice}
            onClick={() => void call("enrollContactCallable", { contactId: contact.id, cadenceId: choice }, "inscrever")}
            className={btn}
          >
            Inscrever
          </button>
        </div>
        {alert}
      </div>
    );
  }

  const shown = total ? Math.min(enrollment.stepIndex + 1, total) : enrollment.stepIndex + 1;
  const act = (name: string, verb: string) => void call(name, { enrollmentId }, verb);
  const stop = () => {
    if (window.confirm("Encerrar a cadência deste contato?")) act("stopEnrollmentCallable", "encerrar");
  };
  return (
    <div className="flex flex-col gap-1 text-xs">
      <span className="font-medium">{enrollment.cadenceName}</span>
      {total !== null && <span>{`Passo ${shown} de ${total}`}</span>}
      <span>{ENROLLMENT_STATUS_LABEL[enrollment.status]}</span>
      {enrollment.status === "paused" && enrollment.pauseReason && (
        <span className="text-zinc-600">{PAUSE_REASON_LABEL[enrollment.pauseReason]}</span>
      )}
      {canAct && (
        <div className="flex gap-1">
          {enrollment.status === "active" && (
            <button type="button" disabled={busy} onClick={() => act("pauseEnrollmentCallable", "pausar")} className={btn}>
              Pausar
            </button>
          )}
          {enrollment.status === "paused" && (
            <button type="button" disabled={busy} onClick={() => act("resumeEnrollmentCallable", "retomar")} className={btn}>
              Retomar
            </button>
          )}
          <button type="button" disabled={busy} onClick={stop} className={btn}>
            Encerrar
          </button>
        </div>
      )}
      {alert}
    </div>
  );
}
