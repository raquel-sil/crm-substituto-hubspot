import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Company, type UserDoc } from "@crm/shared";
import { isOwnershipExpired, resolveOwner } from "../../src/domain/ownership";

const DAY = 86_400_000;
const now = new Date("2026-12-04T12:00:00Z");
const tsAt = (d: Date) => ({ seconds: Math.floor(d.getTime() / 1000), nanoseconds: 0, toDate: () => d });
const daysAgo = (n: number) => tsAt(new Date(now.getTime() - n * DAY));
const ts = tsAt(new Date(0));
const OWNER = "owner@startrh.io";
const OTHER = "other@startrh.io";

const company = (over: Partial<Company> = {}): Company => ({
  domain: "acme.com",
  name: "Acme",
  nameLower: "acme",
  apolloOrgId: null,
  hubspotId: null,
  ownerEmail: OWNER,
  ownershipAnchorAt: daysAgo(1),
  activeCadenceCount: 0,
  openDealCount: 0,
  allContactsDisqualified: false,
  source: "apollo_auto",
  createdAt: ts,
  updatedAt: ts,
  ...over,
});
const user = (over: Partial<UserDoc> = {}): UserDoc => ({
  email: OWNER,
  uid: null,
  name: OWNER,
  active: true,
  inRotation: true,
  rotationWeight: 1,
  maxActiveLeads: 10,
  activeLeadCount: 0,
  channelsConnected: true,
  createdAt: ts,
  ...over,
});

describe("isOwnershipExpired", () => {
  const exp = (c: Company) => isOwnershipExpired(c, now, DEFAULT_SETTINGS);
  it("89 days without activity is not expired; 90 is", () => {
    expect(exp(company({ ownershipAnchorAt: daysAgo(89) }))).toBe(false);
    expect(exp(company({ ownershipAnchorAt: daysAgo(90) }))).toBe(true);
  });
  it("active cadence or open deal keeps ownership", () => {
    expect(exp(company({ ownershipAnchorAt: daysAgo(200), activeCadenceCount: 1 }))).toBe(false);
    expect(exp(company({ ownershipAnchorAt: daysAgo(200), openDealCount: 1 }))).toBe(false);
  });
  it("all contacts disqualified expires regardless of anchor", () => {
    expect(exp(company({ allContactsDisqualified: true }))).toBe(true);
  });
  it("null owner is expired", () => {
    expect(exp(company({ ownerEmail: null }))).toBe(true);
  });
  it("null anchor: expired without cadence/deal, kept with one", () => {
    expect(exp(company({ ownershipAnchorAt: null }))).toBe(true);
    expect(exp(company({ ownershipAnchorAt: null, activeCadenceCount: 1 }))).toBe(false);
    expect(exp(company({ ownershipAnchorAt: null, openDealCount: 1 }))).toBe(false);
  });
});

describe("resolveOwner", () => {
  const base = { now, settings: DEFAULT_SETTINGS };
  it("keeps valid active owner even for another SDR's domain_list upload", () => {
    expect(
      resolveOwner({ ...base, company: company(), owner: user(), source: "domain_list", uploaderEmail: OTHER }),
    ).toEqual({ kind: "keep", email: OWNER });
  });
  it("rotates when owner is inactive (apollo_auto)", () => {
    expect(
      resolveOwner({ ...base, company: company(), owner: user({ active: false }), source: "apollo_auto" }),
    ).toEqual({ kind: "rotate" });
  });
  it("rotates when owner doc is missing", () => {
    expect(resolveOwner({ ...base, company: company(), owner: null, source: "apollo_auto" })).toEqual({
      kind: "rotate",
    });
  });
  it("new company: domain_list assigns uploader, apollo_auto rotates", () => {
    expect(
      resolveOwner({ ...base, company: null, owner: null, source: "domain_list", uploaderEmail: OTHER }),
    ).toEqual({ kind: "assign", email: OTHER });
    expect(resolveOwner({ ...base, company: null, owner: null, source: "apollo_auto" })).toEqual({
      kind: "rotate",
    });
  });
  it("expired owner + domain_list assigns uploader", () => {
    expect(
      resolveOwner({
        ...base,
        company: company({ ownershipAnchorAt: daysAgo(100) }),
        owner: user(),
        source: "domain_list",
        uploaderEmail: OTHER,
      }),
    ).toEqual({ kind: "assign", email: OTHER });
  });
  it("throws for domain_list without uploaderEmail", () => {
    expect(() => resolveOwner({ ...base, company: null, owner: null, source: "domain_list" })).toThrow();
  });
});
