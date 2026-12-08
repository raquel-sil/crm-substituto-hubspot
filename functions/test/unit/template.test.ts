import { describe, expect, it } from "vitest";
import { renderTemplate, validateSteps, validateTemplate } from "../../src/domain/template";

const vars = { primeiro_nome: "Ana", nome: "Ana Souza", empresa: "Acme", cargo: "", sdr_nome: "Raquel" };
const email = (o: object = {}) => ({ channel: "email", delayBusinessDays: 0, subject: "Oi", body: "Texto", ...o });
const fails = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as { code: string; message: string };
  }
  throw new Error("no throw");
};

describe("renderTemplate", () => {
  it("replaces variables", () => {
    expect(renderTemplate("Oi {{primeiro_nome}}, tudo bem na {{empresa}}?", vars)).toBe("Oi Ana, tudo bem na Acme?");
  });
  it("empty variable becomes empty string", () => {
    expect(renderTemplate("[{{cargo}}]", vars)).toBe("[]");
  });
  it("unknown variable throws in pt-BR", () => {
    expect(() => validateTemplate("Oi {{x}}")).toThrow("Variável desconhecida: {{x}}");
    expect(() => renderTemplate("Oi {{x}}", vars)).toThrow("Variável desconhecida: {{x}}");
  });
});

describe("validateSteps", () => {
  it("accepts a valid cadence and drops the invite body", () => {
    const out = validateSteps([
      email(),
      { channel: "linkedin_invite", delayBusinessDays: 1, body: "nota" },
      email({ threadWithPrevious: true, delayBusinessDays: 3 }),
    ]);
    expect(out[1]).toEqual({ channel: "linkedin_invite", delayBusinessDays: 1, body: "" });
    expect(out[2].threadWithPrevious).toBe(true);
  });
  it("requires 1 to 12 steps", () => {
    expect(fails(() => validateSteps([])).code).toBe("invalid-argument");
    expect(fails(() => validateSteps(Array.from({ length: 13 }, () => email()))).code).toBe("invalid-argument");
    expect(validateSteps(Array.from({ length: 12 }, () => email()))).toHaveLength(12);
  });
  it("delay must be an integer 0..30", () => {
    for (const d of [-1, 31, 1.5, "2"]) {
      expect(fails(() => validateSteps([email({ delayBusinessDays: d })])).code).toBe("invalid-argument");
    }
    expect(validateSteps([email({ delayBusinessDays: 30 })])).toHaveLength(1);
  });
  it("email needs subject and body", () => {
    expect(fails(() => validateSteps([email({ subject: "" })])).code).toBe("invalid-argument");
    expect(fails(() => validateSteps([email({ body: " " })])).code).toBe("invalid-argument");
  });
  it("linkedin message/comment need body; comment max 1250", () => {
    expect(fails(() => validateSteps([{ channel: "linkedin_message", delayBusinessDays: 0, body: "" }])).code).toBe("invalid-argument");
    expect(fails(() => validateSteps([{ channel: "linkedin_comment", delayBusinessDays: 0, body: "x".repeat(1251) }])).code).toBe("invalid-argument");
    expect(validateSteps([{ channel: "linkedin_comment", delayBusinessDays: 0, body: "x".repeat(1250) }])).toHaveLength(1);
  });
  it("threadWithPrevious only on email after an email", () => {
    expect(fails(() => validateSteps([email({ threadWithPrevious: true })])).code).toBe("invalid-argument");
    expect(
      fails(() => validateSteps([email(), { channel: "linkedin_message", delayBusinessDays: 1, body: "x", threadWithPrevious: true }])).code,
    ).toBe("invalid-argument");
  });
  it("rejects unknown template variables", () => {
    expect(fails(() => validateSteps([email({ body: "{{foo}}" })])).message).toContain("Variável desconhecida: {{foo}}");
  });
});
