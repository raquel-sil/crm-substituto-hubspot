import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { assertAllowedEmail, roleFor } from "../../src/auth/roles";

describe("roleFor", () => {
  it("master email -> master", () => {
    expect(roleFor("comercial@startrh.io", DEFAULT_SETTINGS)).toBe("master");
  });
  it("other -> sdr", () => {
    expect(roleFor("ana@startrh.io", DEFAULT_SETTINGS)).toBe("sdr");
  });
  it("is case-insensitive", () => {
    expect(roleFor("Comercial@StartRH.io", DEFAULT_SETTINGS)).toBe("master");
  });
});

describe("assertAllowedEmail", () => {
  it("accepts verified domain email", () => {
    expect(() => assertAllowedEmail("Ana@StartRH.io", true, DEFAULT_SETTINGS)).not.toThrow();
  });
  it.each([
    ["ana@gmail.com", true],
    ["ana@startrh.io", false],
    ["ana@startrh.io.evil.com", true],
    ["ana@xstartrh.io", true],
    [undefined, true],
  ])("rejects %s verified=%s", (email, verified) => {
    expect(() => assertAllowedEmail(email, verified, DEFAULT_SETTINGS)).toThrow(
      "Use sua conta @startrh.io",
    );
  });
});
