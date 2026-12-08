import { describe, expect, it } from "vitest";
import { parseDomainList } from "@crm/shared";

describe("parseDomainList", () => {
  it("splits, normalizes, dedups and reports invalid", () => {
    expect(parseDomainList("https://www.Acme.com\nacme.com; rh@beta.com.br,\n\nxx")).toEqual({
      domains: ["acme.com", "beta.com.br"],
      invalid: ["xx"],
    });
  });
  it("handles empty input", () => {
    expect(parseDomainList("")).toEqual({ domains: [], invalid: [] });
  });
});
