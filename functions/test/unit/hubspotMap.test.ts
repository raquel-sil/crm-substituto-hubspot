import { describe, expect, it } from "vitest";
import { mapCompany, mapContact, mapDeal } from "../../src/domain/hubspotMap";
import type { Settings } from "@crm/shared";

const owners = new Map([["77", "Ana@StartRH.com"]]);
const settings = { hubspotDncLeadStatuses: ["UNQUALIFIED", "BAD_TIMING"] } as Settings;
const contact = (properties: Record<string, string | null>) =>
  mapContact({ id: "c1", properties: { country: "Brazil", ...properties } }, owners, settings);

describe("mapCompany", () => {
  it("maps domain, name and lowercased owner", () => {
    const c = mapCompany(
      { id: "9", properties: { name: "Acme", domain: "https://www.Acme.com.br/x", hubspot_owner_id: "77" } },
      owners,
    );
    expect(c).toEqual({
      hubspotId: "9",
      domain: "acme.com.br",
      name: "Acme",
      nameLower: "acme",
      ownerEmail: "ana@startrh.com",
      source: "hubspot",
    });
  });
  it("returns null without a valid domain", () => {
    expect(mapCompany({ id: "1", properties: { name: "X", domain: "not a domain" } }, owners)).toBeNull();
    expect(mapCompany({ id: "1", properties: { name: "X" } }, owners)).toBeNull();
  });
  it("ownerEmail null for unknown owner", () => {
    expect(mapCompany({ id: "1", properties: { domain: "a.com", hubspot_owner_id: "5" } }, owners)?.ownerEmail).toBeNull();
  });
});

describe("mapContact", () => {
  it("maps a clean Brazilian contact", () => {
    const r = contact({
      email: "Joe@Acme.com",
      firstname: "Joe",
      lastname: "D",
      jobtitle: "CEO",
      hs_linkedin_url: "https://www.linkedin.com/in/Joe-D/",
      hubspot_owner_id: "77",
      associatedcompanyid: "9",
    });
    expect(r.dnc).toEqual([]);
    expect(r.contact).toMatchObject({
      hubspotId: "c1",
      email: "joe@acme.com",
      firstName: "Joe",
      lastName: "D",
      title: "CEO",
      linkedinSlug: "joe-d",
      country: "Brazil",
      ownerEmail: "ana@startrh.com",
      status: "novo",
      cadenceBlocked: null,
      source: "hubspot",
    });
  });
  it("blocks non-Brazil as exterior", () => {
    expect(contact({ country: "United States" }).contact.cadenceBlocked).toBe("exterior");
  });
  it("accepts padded Brasil", () => {
    expect(contact({ country: " Brasil " }).contact.cadenceBlocked).toBeNull();
  });
  it("blocks empty or missing country as localizacao_desconhecida", () => {
    expect(contact({ country: "  " }).contact.cadenceBlocked).toBe("localizacao_desconhecida");
    expect(contact({ country: null }).contact.cadenceBlocked).toBe("localizacao_desconhecida");
  });
  it("blocks enrolled sequences", () => {
    expect(contact({ hs_sequences_is_enrolled: "true" }).contact.cadenceBlocked).toBe("hubspot_sequence");
  });
  it("optout produces dnc keys and nao_contatar", () => {
    const r = contact({ email: "a@b.com", hs_linkedin_url: "linkedin.com/in/aa", hs_email_optout: "true" });
    expect(r.dnc).toEqual(["email:a@b.com", "linkedin:aa"]);
    expect(r.contact.status).toBe("desqualificado");
    expect(r.contact.cadenceBlocked).toBe("nao_contatar");
  });
  it("lead status in settings list is dnc", () => {
    const r = contact({ email: "a@b.com", hs_lead_status: "unqualified" });
    expect(r.dnc).toEqual(["email:a@b.com"]);
    expect(r.contact.cadenceBlocked).toBe("nao_contatar");
  });
  it("lead status outside list is not dnc", () => {
    expect(contact({ hs_lead_status: "OPEN" }).contact.cadenceBlocked).toBeNull();
  });
  it("priority: nao_contatar > exterior > desconhecida > sequence", () => {
    const base = { hs_sequences_is_enrolled: "true" };
    expect(contact({ ...base, country: "US", hs_email_optout: "true" }).contact.cadenceBlocked).toBe("nao_contatar");
    expect(contact({ ...base, country: "US" }).contact.cadenceBlocked).toBe("exterior");
    expect(contact({ ...base, country: "" }).contact.cadenceBlocked).toBe("localizacao_desconhecida");
  });
});

describe("mapDeal", () => {
  it("maps fields and associations", () => {
    const d = mapDeal(
      {
        id: "d1",
        properties: { dealname: "Big", amount: "1500.50", dealstage: "qualified", hubspot_owner_id: "77" },
        associations: {
          companies: { results: [{ id: "9", type: "deal_to_company" }] },
          contacts: { results: [{ id: "c1" }, { id: "c2" }] },
        },
      },
      owners,
    );
    expect(d).toEqual({
      hubspotId: "d1",
      name: "Big",
      amount: 1500.5,
      hubspotStage: "qualified",
      ownerEmail: "ana@startrh.com",
      companyHubspotId: "9",
      contactHubspotIds: ["c1", "c2"],
    });
  });
  it("handles missing amount and associations", () => {
    const d = mapDeal({ id: "d2", properties: { dealname: "S" } }, owners);
    expect(d).toMatchObject({ amount: null, ownerEmail: null, companyHubspotId: null, contactHubspotIds: [] });
  });
});
