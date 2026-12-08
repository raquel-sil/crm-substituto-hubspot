import { describe, expect, it } from "vitest";
import { companiesQuery, mergeCompanyResults } from "./queries";

const ME = "ana@startrh.io";

describe("companiesQuery", () => {
  it("owner 'mine' filters by the user's ownerEmail", () => {
    const specs = companiesQuery({ owner: "mine", search: "" }, ME);
    expect(specs).toHaveLength(1);
    expect(specs[0].ownerEmail).toBe(ME);
    expect(specs[0].orderBy).toBe("nameLower");
  });

  it("owner 'all' has no owner filter", () => {
    const specs = companiesQuery({ owner: "all", search: "" }, ME);
    expect(specs[0].ownerEmail).toBeUndefined();
  });

  it("owner as an email filters by that SDR", () => {
    const specs = companiesQuery({ owner: "Bob@StartRH.io", search: "" }, ME);
    expect(specs[0].ownerEmail).toBe("bob@startrh.io");
  });

  it("search with uppercase lowercases the term and queries nameLower and domain prefixes", () => {
    const specs = companiesQuery({ owner: "mine", search: "  ACME Ltda " }, ME);
    expect(specs).toHaveLength(2);
    const byName = specs.find((s) => s.orderBy === "nameLower")!;
    const byDomain = specs.find((s) => s.orderBy === "domain")!;
    expect(byName.start).toBe("acme ltda");
    expect(byName.end).toBe("acme ltda\uf8ff");
    expect(byDomain.start).toBe("acme ltda");
    expect(byName.ownerEmail).toBe(ME);
    expect(byDomain.ownerEmail).toBe(ME);
  });
});

describe("mergeCompanyResults", () => {
  it("dedupes by domain and sorts by nameLower", () => {
    const a = [{ domain: "b.com", nameLower: "b" }, { domain: "a.com", nameLower: "a" }];
    const b = [{ domain: "b.com", nameLower: "b" }, { domain: "c.com", nameLower: "c" }];
    expect(mergeCompanyResults([a, b]).map((c) => c.domain)).toEqual(["a.com", "b.com", "c.com"]);
  });
});
