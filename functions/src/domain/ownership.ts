import type { Company, IngestSourceType, Settings, UserDoc } from "@crm/shared";

const DAY_MS = 86_400_000;

/**
 * Ownership is expired when there is no owner, every contact is disqualified,
 * or there is no active cadence/open deal and the anchor is at least
 * `ownershipDays` old (>= threshold: exactly 90 days is expired).
 *
 * A null anchor cannot prove recent activity, so with no active cadence and no
 * open deal it counts as expired; with either one it is kept.
 */
export function isOwnershipExpired(
  c: Pick<
    Company,
    "ownerEmail" | "ownershipAnchorAt" | "activeCadenceCount" | "openDealCount" | "allContactsDisqualified"
  >,
  now: Date,
  s: Settings,
): boolean {
  if (c.ownerEmail === null) return true;
  if (c.allContactsDisqualified) return true;
  if (c.activeCadenceCount > 0 || c.openDealCount > 0) return false;
  if (c.ownershipAnchorAt === null) return true;
  return now.getTime() - c.ownershipAnchorAt.toDate().getTime() >= s.ownershipDays * DAY_MS;
}

export type OwnerResolution =
  | { kind: "keep"; email: string }
  | { kind: "assign"; email: string }
  | { kind: "rotate" };

export function resolveOwner(input: {
  company: Company | null;
  owner: UserDoc | null;
  source: IngestSourceType;
  uploaderEmail?: string;
  now: Date;
  settings: Settings;
}): OwnerResolution {
  const { company, owner, source, uploaderEmail, now, settings } = input;
  if (source === "domain_list" && !uploaderEmail) {
    throw new Error("resolveOwner: uploaderEmail is required when source is domain_list");
  }
  if (
    company !== null &&
    company.ownerEmail !== null &&
    owner !== null &&
    owner.active &&
    !isOwnershipExpired(company, now, settings)
  ) {
    return { kind: "keep", email: company.ownerEmail };
  }
  if (source === "domain_list") return { kind: "assign", email: uploaderEmail! };
  return { kind: "rotate" };
}

/**
 * users.activeLeadCount covers contacts that are not disqualified and not from HubSpot (the
 * import never counts them), owned by the SDR, in companies the SDR currently owns.
 */
export const countsAsActiveLead = (c: { status?: unknown; source?: unknown }): boolean =>
  c.status !== "desqualificado" && c.source !== "hubspot";
