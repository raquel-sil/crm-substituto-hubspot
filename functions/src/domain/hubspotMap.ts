import { dncKeys, isBrazilLocation, linkedinSlug, normalizeDomain } from "@crm/shared";
import type { Company, Contact, DncEntry, Settings } from "@crm/shared";
import type { HubspotRecord } from "../integrations/hubspot";

function ownerEmail(raw: HubspotRecord, ownersById: Map<string, string>): string | null {
  const id = raw.properties?.hubspot_owner_id;
  const email = id ? ownersById.get(String(id)) : undefined;
  return email ? email.trim().toLowerCase() : null;
}

const str = (v: string | null | undefined): string => (v ?? "").trim();

/** Returns null when the HubSpot company has no valid domain. */
export function mapCompany(raw: HubspotRecord, ownersById: Map<string, string>): Partial<Company> | null {
  const p = raw.properties ?? {};
  const domain = normalizeDomain(p.domain ?? "") ?? normalizeDomain(p.website ?? "");
  if (!domain) return null;
  const name = str(p.name) || domain;
  return {
    hubspotId: raw.id,
    domain,
    name,
    nameLower: name.toLowerCase(),
    ownerEmail: ownerEmail(raw, ownersById),
    source: "hubspot",
  };
}

export function mapContact(
  raw: HubspotRecord,
  ownersById: Map<string, string>,
  s: Settings,
): { contact: Partial<Contact>; dnc: DncEntry["key"][] } {
  const p = raw.properties ?? {};
  const email = str(p.email).toLowerCase() || null;
  const slug = linkedinSlug(p.hs_linkedin_url);
  const country = str(p.country) || null;

  const leadStatus = str(p.hs_lead_status).toLowerCase();
  const doNotContact =
    p.hs_email_optout === "true" ||
    (leadStatus !== "" && s.hubspotDncLeadStatuses.some((x) => x.trim().toLowerCase() === leadStatus));

  let cadenceBlocked: Contact["cadenceBlocked"] = null;
  if (doNotContact) cadenceBlocked = "nao_contatar";
  else if (country && !isBrazilLocation(country)) cadenceBlocked = "exterior";
  else if (!country) cadenceBlocked = "localizacao_desconhecida";
  else if (p.hs_sequences_is_enrolled === "true") cadenceBlocked = "hubspot_sequence";

  const contact: Partial<Contact> = {
    hubspotId: raw.id,
    firstName: str(p.firstname),
    lastName: str(p.lastname),
    title: str(p.jobtitle),
    email,
    linkedinSlug: slug,
    country,
    status: doNotContact ? "desqualificado" : "novo",
    cadenceBlocked,
    source: "hubspot",
  };
  const owner = ownerEmail(raw, ownersById);
  if (owner) contact.ownerEmail = owner;

  return { contact, dnc: doNotContact ? dncKeys({ email, linkedinSlug: slug }) : [] };
}

export interface MappedDeal {
  hubspotId: string;
  name: string;
  amount: number | null;
  hubspotStage: string;
  ownerEmail: string | null;
  companyHubspotId: string | null;
  contactHubspotIds: string[];
}

export function mapDeal(raw: HubspotRecord, ownersById: Map<string, string>): MappedDeal {
  const p = raw.properties ?? {};
  const amount = p.amount != null && p.amount !== "" ? Number(p.amount) : NaN;
  return {
    hubspotId: raw.id,
    name: str(p.dealname),
    amount: Number.isFinite(amount) ? amount : null,
    hubspotStage: str(p.dealstage),
    ownerEmail: ownerEmail(raw, ownersById),
    companyHubspotId: raw.associations?.companies?.results?.[0]?.id ?? null,
    contactHubspotIds: (raw.associations?.contacts?.results ?? []).map((r) => r.id),
  };
}
