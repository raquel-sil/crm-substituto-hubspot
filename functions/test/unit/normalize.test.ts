import { describe, expect, it } from "vitest";
import { dncKeys, isBrazilLocation, linkedinSlug, normalizeDomain } from "@crm/shared";

describe("normalizeDomain", () => {
  it("strips protocol, www, path and query", () => {
    expect(normalizeDomain("https://WWW.Acme.com.br/sobre?x=1")).toBe("acme.com.br");
  });
  it("extracts the domain from an email", () => {
    expect(normalizeDomain("rh@acme.com.br")).toBe("acme.com.br");
  });
  it("ignores @ in path or query", () => {
    expect(normalizeDomain("https://acme.com/x?e=a@b.com")).toBe("acme.com");
    expect(normalizeDomain("https://medium.com/@acme")).toBe("medium.com");
  });
  it("trims whitespace", () => {
    expect(normalizeDomain("  acme.com  ")).toBe("acme.com");
  });
  it("returns null for invalid input", () => {
    expect(normalizeDomain("")).toBeNull();
    expect(normalizeDomain("acme")).toBeNull();
    expect(normalizeDomain("http://")).toBeNull();
  });
});

describe("linkedinSlug", () => {
  it("extracts and lowercases the profile slug", () => {
    expect(linkedinSlug("https://www.linkedin.com/in/Maria-Silva-123/?trk=x")).toBe("maria-silva-123");
    expect(linkedinSlug("linkedin.com/in/maria-silva-123")).toBe("maria-silva-123");
  });
  it("returns null for non-profile urls", () => {
    expect(linkedinSlug("https://linkedin.com/company/acme")).toBeNull();
    expect(linkedinSlug(null)).toBeNull();
    expect(linkedinSlug(undefined)).toBeNull();
  });
});

describe("isBrazilLocation", () => {
  it("accepts Brazil variants", () => {
    for (const v of ["Brazil", "Brasil", "BR", " brazil "]) expect(isBrazilLocation(v)).toBe(true);
  });
  it("rejects others", () => {
    for (const v of ["Portugal", null, ""]) expect(isBrazilLocation(v)).toBe(false);
  });
});

describe("dncKeys", () => {
  it("builds keys for existing identifiers", () => {
    expect(dncKeys({ email: "Ana@Acme.com", linkedinSlug: "ana" })).toEqual(["email:ana@acme.com", "linkedin:ana"]);
    expect(dncKeys({})).toEqual([]);
  });
});
