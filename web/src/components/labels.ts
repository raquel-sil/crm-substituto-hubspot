/** The server's own message (our callables throw pt-BR text), without a "FirebaseError:" prefix. */
function serverMessage(e: unknown): string {
  const raw = (e as { message?: unknown })?.message;
  return typeof raw === "string" ? raw.replace(/^\s*FirebaseError:\s*/, "").trim() : "";
}

/** Maps a Firebase callable/Firestore error to a pt-BR message. */
export function errorMessage(e: unknown): string {
  const code = (e as { code?: string })?.code ?? "";
  if (code.includes("permission-denied")) return "Você não tem permissão para esta ação.";
  if (code.includes("not-found")) return "Registro não encontrado.";
  if (code.includes("invalid-argument")) return serverMessage(e) || "Dados inválidos.";
  if (code.includes("failed-precondition")) return serverMessage(e) || "Não foi possível concluir a ação.";
  if (code.includes("unauthenticated")) return "Sessão expirada. Entre novamente.";
  if (code.includes("unavailable")) return "Serviço indisponível. Tente novamente.";
  return "Ocorreu um erro. Tente novamente.";
}

export const CADENCE_CHANNEL_LABEL = {
  email: "E-mail",
  linkedin_invite: "Convite no LinkedIn",
  linkedin_message: "Mensagem no LinkedIn",
  linkedin_comment: "Comentário no LinkedIn",
  call: "Ligação",
  task: "Tarefa",
} as const;

export const BLOCK_REASON_LABEL = {
  nao_contatar: "Não contatar",
  exterior: "Exterior",
  localizacao_desconhecida: "Localização desconhecida",
  hubspot_sequence: "Em sequência no HubSpot",
} as const;

export const INTERACTION_CHANNEL_LABEL = {
  email: "E-mail",
  linkedin: "LinkedIn",
  phone: "Telefone",
  system: "Sistema",
} as const;

export const ENROLLMENT_STATUS_LABEL = {
  active: "Ativa",
  paused: "Pausada",
  completed: "Concluída",
  stopped: "Encerrada",
} as const;

export const PAUSE_REASON_LABEL = {
  ausencia: "Contato ausente (resposta automática)",
  manual: "Pausada manualmente",
  sem_dono: "Empresa sem responsável",
  conta_desconectada: "Conta do SDR desconectada",
  ausencia_limite: "Limite de retomadas por ausência atingido",
} as const;

/** Why enrollContact refused (EnrollRefusal in functions/src/services/enrollment.ts). */
export const ENROLL_REFUSAL_LABEL = {
  blocked: "Este contato está bloqueado para cadências",
  disqualified: "Este contato está desqualificado",
  dnc: "Este contato está na lista de não contatar",
  no_owner: "A empresa deste contato não tem responsável",
  already_enrolled: "Este contato já está em uma cadência",
  no_channel_for_cadence: "Este contato não tem e-mail nem LinkedIn para os passos dessa cadência",
  archived_cadence: "Esta cadência foi arquivada",
} as const;

export const formatAt = (at: { toDate(): Date }) =>
  at.toDate().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });
