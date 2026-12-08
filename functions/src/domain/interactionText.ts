import type { CadenceStep, InteractionKind } from "@crm/shared";

/** Facts used to build an interaction's pt-BR description. */
export type InteractionDetails = {
  cadenceName?: string;
  /** Position of the e-mail among the cadence's e-mail steps, from 1 (see emailNumber). */
  emailNumber?: number;
  /** Link label (tracking) of a click. */
  link?: string;
  suspectedBot?: boolean;
  /** step_skipped: the full pt-BR reason, used as the description. */
  reason?: string;
  taskKind?: "call" | "task";
  /** message_received: where the message came in. */
  channel?: "email" | "linkedin";
};

/** "nº do e-mail": counts only the e-mail steps of the cadence up to `stepIndex`, from 1. */
export function emailNumber(steps: ReadonlyArray<Pick<CadenceStep, "channel">>, stepIndex: number): number {
  return steps.slice(0, stepIndex + 1).filter((s) => s.channel === "email").length;
}

/** Exact pt-BR description of an interaction (§13.1). */
export function describeInteraction(kind: InteractionKind, d: InteractionDetails): string {
  switch (kind) {
    case "email_sent":
      return `Enviou o e-mail ${d.emailNumber} da cadência ${d.cadenceName}`;
    case "email_opened":
      return `Abriu o e-mail ${d.emailNumber} da cadência ${d.cadenceName}`;
    case "link_clicked":
      return d.suspectedBot
        ? `Possível clique automático no link ${d.link} do e-mail ${d.emailNumber}`
        : `Clicou no link ${d.link} do e-mail ${d.emailNumber}`;
    case "email_replied":
      return "Respondeu por e-mail";
    case "invite_sent":
      return "Enviou convite de conexão no LinkedIn";
    case "invite_accepted":
      return "Aceitou o convite de conexão no LinkedIn";
    case "linkedin_message_sent":
      return "Enviou mensagem no LinkedIn";
    case "linkedin_replied":
      return "Respondeu no LinkedIn";
    case "comment_posted":
      return "Comentou um post no LinkedIn";
    case "step_skipped":
      return d.reason ?? "Etapa pulada";
    case "call_task_created":
      return d.taskKind === "call" ? "Tarefa de ligação criada" : "Tarefa criada";
    case "phone_found":
      return "Telefone obtido pelo Apollo";
    case "phone_not_found":
      return "Telefone não encontrado pelo Apollo";
    case "cadence_paused":
      return `Cadência ${d.cadenceName} pausada`;
    case "cadence_resumed":
      return `Cadência ${d.cadenceName} retomada`;
    case "contact_disqualified":
      return "Desqualificado por resposta negativa";
    case "cadence_stopped":
      return `Cadência ${d.cadenceName} encerrada`;
    case "message_received":
      return d.channel === "linkedin" ? "Mensagem recebida pelo LinkedIn" : "Mensagem recebida por e-mail";
  }
}
