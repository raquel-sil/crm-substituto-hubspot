import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type CreditUsage } from "@crm/shared";
import { evaluateSpend, monthKey } from "../../src/domain/credits";

const s = { ...DEFAULT_SETTINGS, monthlyCreditCap: 1000, phoneReserve: 150 };
const usage = (p: Partial<CreditUsage>): CreditUsage => ({
  month: "2026-12",
  emailSpent: 0,
  phoneSpent: 0,
  warned80: false,
  warned100: false,
  ...p,
});

describe("monthKey", () => {
  it("uses the given timezone", () => {
    expect(monthKey(new Date("2026-12-01T02:00:00Z"), "America/Sao_Paulo")).toBe("2026-11");
    expect(monthKey(new Date("2026-12-01T12:00:00Z"), "America/Sao_Paulo")).toBe("2026-12");
  });
});

describe("evaluateSpend", () => {
  it("allows email up to cap minus phone reserve", () => {
    expect(evaluateSpend("email", usage({ emailSpent: 849 }), s).allowed).toBe(true);
    const r = evaluateSpend("email", usage({ emailSpent: 850 }), s);
    expect(r.allowed).toBe(false);
    expect(r.reached100).toBe(true);
  });
  it("denies email when phone spend already pushed total to the cap", () => {
    const r = evaluateSpend("email", usage({ emailSpent: 400, phoneSpent: 600 }), s);
    expect(r.allowed).toBe(false);
    expect(r.reached100).toBe(true);
  });
  it("allows phone up to the full cap", () => {
    expect(evaluateSpend("phone", usage({ emailSpent: 850, phoneSpent: 142 }), s).allowed).toBe(true);
    const r = evaluateSpend("phone", usage({ emailSpent: 850, phoneSpent: 143 }), s);
    expect(r.allowed).toBe(false);
    expect(r.reached100).toBe(false);
  });
  it("flags crossing 80%", () => {
    expect(evaluateSpend("email", usage({ emailSpent: 799 }), s).crossed80).toBe(true);
    expect(evaluateSpend("email", usage({ emailSpent: 798 }), s).crossed80).toBe(false);
    expect(evaluateSpend("email", usage({ emailSpent: 800 }), s).crossed80).toBe(false);
  });
});

describe("emailRemaining", () => {
  it("is the smaller of the email budget and the total cap, never negative", async () => {
    const { emailRemaining } = await import("../../src/domain/credits");
    expect(emailRemaining(usage({}), s)).toBe(850);
    expect(emailRemaining(usage({ emailSpent: 800 }), s)).toBe(50);
    expect(emailRemaining(usage({ emailSpent: 400, phoneSpent: 590 }), s)).toBe(10);
    expect(emailRemaining(usage({ emailSpent: 900 }), s)).toBe(0);
  });
});
