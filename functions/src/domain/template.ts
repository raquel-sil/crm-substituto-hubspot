import { HttpsError } from "firebase-functions/v2/https";
import { TEMPLATE_PLACEHOLDER, normalizeSteps, unknownVariableError, type CadenceStep, type TemplateVars } from "@crm/shared";

export type { TemplateVars };

/** Throws `Variável desconhecida: {{x}}` for any placeholder outside TEMPLATE_VARS. */
export function validateTemplate(text: string): void {
  const err = unknownVariableError(text);
  if (err) throw new Error(err);
}

/** Replaces {{var}} with its value; empty values become ''. */
export function renderTemplate(text: string, vars: TemplateVars): string {
  validateTemplate(text);
  return text.replace(TEMPLATE_PLACEHOLDER, (_m, name: string) => vars[name as keyof TemplateVars] ?? "");
}

/** Validates and normalizes cadence steps; throws HttpsError(invalid-argument) in pt-BR. */
export function validateSteps(input: unknown): CadenceStep[] {
  const r = normalizeSteps(input);
  if ("error" in r) throw new HttpsError("invalid-argument", r.error);
  return r.steps;
}
