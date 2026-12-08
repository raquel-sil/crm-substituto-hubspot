import { TEMPLATE_VARS } from "./template";
import type { CadenceStep } from "./types";

export const MAX_STEPS = 12;
export const MAX_DELAY_DAYS = 30;
export const MAX_COMMENT_LENGTH = 1250;
export const TEMPLATE_PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

const CHANNELS = ["email", "linkedin_invite", "linkedin_message", "linkedin_comment", "call", "task"];

/** pt-BR message for the first unknown {{variable}} in the text, or null. */
export function unknownVariableError(text: string): string | null {
  for (const m of text.matchAll(TEMPLATE_PLACEHOLDER)) {
    if (!(TEMPLATE_VARS as readonly string[]).includes(m[1])) return `Variável desconhecida: {{${m[1]}}}`;
  }
  return null;
}

/** Validates and normalizes cadence steps. Messages are pt-BR and shared by server and editor. */
export function normalizeSteps(input: unknown): { steps: CadenceStep[] } | { error: string } {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_STEPS) {
    return { error: `A cadência deve ter de 1 a ${MAX_STEPS} passos` };
  }
  const out: CadenceStep[] = [];
  let seenEmail = false;
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    const n = i + 1;
    const err = (m: string) => ({ error: `Passo ${n}: ${m}` });
    if (!raw || typeof raw !== "object") return err("dados inválidos");
    const s = raw as Record<string, unknown>;
    if (typeof s.channel !== "string" || !CHANNELS.includes(s.channel)) return err("canal inválido");
    const channel = s.channel as CadenceStep["channel"];
    const delay = s.delayBusinessDays;
    if (!Number.isInteger(delay) || (delay as number) < 0 || (delay as number) > MAX_DELAY_DAYS) {
      return err(`o atraso deve ser um inteiro de 0 a ${MAX_DELAY_DAYS} dias úteis`);
    }
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const subject = text(s.subject);
    // The invite goes without a note, so any body is dropped.
    const body = channel === "linkedin_invite" ? "" : text(s.body);
    if (channel === "email" && (!subject || !body)) return err("e-mail exige assunto e corpo");
    if ((channel === "linkedin_message" || channel === "linkedin_comment") && !body) return err("este canal exige texto");
    if (channel === "linkedin_comment" && body.length > MAX_COMMENT_LENGTH) {
      return err(`o comentário pode ter no máximo ${MAX_COMMENT_LENGTH} caracteres`);
    }
    if (s.threadWithPrevious !== undefined && typeof s.threadWithPrevious !== "boolean") {
      return err("valor inválido para responder na mesma conversa");
    }
    if (s.threadWithPrevious === true && !(channel === "email" && seenEmail)) {
      return err("responder na mesma conversa só vale para e-mail após outro e-mail");
    }
    const varError = unknownVariableError(channel === "email" ? `${subject}\n${body}` : body);
    if (varError) return err(varError);
    if (channel === "email") seenEmail = true;
    const step: CadenceStep = { channel, delayBusinessDays: delay as number, body };
    if (channel === "email") {
      step.subject = subject;
      if (s.threadWithPrevious === true) step.threadWithPrevious = true;
    }
    out.push(step);
  }
  return { steps: out };
}

/** Deep equality of two normalized step lists (key order independent). */
export function sameSteps(a: CadenceStep[], b: CadenceStep[]): boolean {
  const norm = (s: CadenceStep) =>
    JSON.stringify([s.channel, s.delayBusinessDays, s.subject ?? "", s.body, s.threadWithPrevious === true]);
  return a.length === b.length && a.every((s, i) => norm(s) === norm(b[i]));
}
