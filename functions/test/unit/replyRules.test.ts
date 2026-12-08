import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Enrollment } from "@crm/shared";
import { decideReplyAction } from "../../src/domain/replyRules";

const NOW = new Date("2026-12-10T15:00:00Z"); // Thursday
const enr = (oooResumes: number): Enrollment =>
  ({ status: "active", oooResumes, ownerEmail: "a@startrh.io" }) as unknown as Enrollment;

describe("decideReplyAction", () => {
  it("negativa disqualifies, with or without enrollment", () => {
    expect(decideReplyAction({ category: "negativa", returnDate: null }, enr(0), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "disqualify",
    });
    expect(decideReplyAction({ category: "negativa", returnDate: null }, null, NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "disqualify",
    });
  });

  it("real and incerta are both treated as a real reply", () => {
    expect(decideReplyAction({ category: "real", returnDate: null }, enr(0), NOW, DEFAULT_SETTINGS)).toEqual({ kind: "real" });
    expect(decideReplyAction({ category: "incerta", returnDate: null }, enr(0), NOW, DEFAULT_SETTINGS)).toEqual({ kind: "real" });
  });

  it("ausencia with a return date resumes that day at 09:00 (America/Sao_Paulo)", () => {
    const d = decideReplyAction({ category: "ausencia", returnDate: "2027-01-12" }, enr(0), NOW, DEFAULT_SETTINGS);
    expect(d).toEqual({ kind: "pause_ooo", resumeAt: new Date("2027-01-12T12:00:00Z") });
  });

  it("ausencia without a date (or with a past/invalid date) resumes in oooPauseDays business days", () => {
    const expected = new Date("2026-12-21T15:00:00Z"); // +7 business days from Thu 10/12
    for (const returnDate of [null, "2026-01-01", "garbage"]) {
      const d = decideReplyAction({ category: "ausencia", returnDate }, enr(1), NOW, DEFAULT_SETTINGS);
      expect(d).toEqual({ kind: "pause_ooo", resumeAt: expected });
    }
  });

  it("a date before today or more than 6 months ahead is treated as no date", () => {
    const expected = new Date("2026-12-21T15:00:00Z");
    for (const returnDate of ["2026-12-09", "2025-12-15", "2027-06-11", "2027-12-15"]) {
      const d = decideReplyAction({ category: "ausencia", returnDate }, enr(0), NOW, DEFAULT_SETTINGS);
      expect(d).toEqual({ kind: "pause_ooo", resumeAt: expected });
    }
    // boundary: exactly 6 months ahead is still accepted
    const ok = decideReplyAction({ category: "ausencia", returnDate: "2027-06-10" }, enr(0), NOW, DEFAULT_SETTINGS);
    expect(ok).toEqual({ kind: "pause_ooo", resumeAt: new Date("2027-06-10T12:00:00Z") });
  });

  it("the 3rd absence (oooResumes already at the max) hits the limit", () => {
    expect(decideReplyAction({ category: "ausencia", returnDate: "2027-01-12" }, enr(2), NOW, DEFAULT_SETTINGS)).toEqual({
      kind: "pause_ooo_limit",
    });
  });
});
