/** Variables available in cadence templates, written as {{name}}. */
export const TEMPLATE_VARS = ["primeiro_nome", "nome", "empresa", "cargo", "sdr_nome"] as const;
export type TemplateVar = (typeof TEMPLATE_VARS)[number];
export type TemplateVars = Record<TemplateVar, string>;

export const TEMPLATE_VAR_LABEL: Record<TemplateVar, string> = {
  primeiro_nome: "Primeiro nome do contato",
  nome: "Nome completo do contato",
  empresa: "Empresa",
  cargo: "Cargo",
  sdr_nome: "Nome do SDR",
};

/** Sample data for the editor preview. */
export const SAMPLE_TEMPLATE_VARS: TemplateVars = {
  primeiro_nome: "Ana",
  nome: "Ana Souza",
  empresa: "Acme",
  cargo: "Gerente de RH",
  sdr_nome: "Raquel",
};
