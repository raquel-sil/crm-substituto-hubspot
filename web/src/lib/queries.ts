import {
  collection,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  where,
  type QueryConstraint,
} from "firebase/firestore";
import type { Company } from "@crm/shared";
import { getDb } from "@/lib/firebase";

export const PAGE_SIZE = 50;

export interface CompanyFilter {
  /** 'mine' = the signed-in user, 'all' = no owner filter, otherwise an SDR email. */
  owner: "mine" | "all" | string;
  search: string;
}

/** Pure description of one Firestore query (testable without the SDK). */
export interface CompanyQuerySpec {
  ownerEmail?: string;
  orderBy: "nameLower" | "domain";
  /** Inclusive lower bound of the prefix range. */
  start?: string;
  /** Exclusive upper bound of the prefix range. */
  end?: string;
  limit: number;
}

/**
 * Firestore cannot OR a prefix search over two fields, so a search yields two
 * specs (nameLower prefix and domain prefix) that the caller merges.
 */
export function companiesQuery(filter: CompanyFilter, userEmail: string): CompanyQuerySpec[] {
  const ownerEmail =
    filter.owner === "all" ? undefined : filter.owner === "mine" ? userEmail.toLowerCase() : filter.owner.toLowerCase();
  const term = filter.search.trim().toLowerCase();
  if (!term) return [{ ownerEmail, orderBy: "nameLower", limit: PAGE_SIZE }];
  const range = { start: term, end: term + "\uf8ff", limit: PAGE_SIZE };
  return [
    { ownerEmail, orderBy: "nameLower", ...range },
    { ownerEmail, orderBy: "domain", ...range },
  ];
}

export function mergeCompanyResults<T extends { domain: string; nameLower?: string }>(lists: T[][]): T[] {
  const byDomain = new Map<string, T>();
  for (const list of lists) for (const c of list) if (!byDomain.has(c.domain)) byDomain.set(c.domain, c);
  return [...byDomain.values()].sort((a, b) => (a.nameLower ?? a.domain).localeCompare(b.nameLower ?? b.domain));
}

function constraintsFor(spec: CompanyQuerySpec): QueryConstraint[] {
  const field = spec.orderBy === "domain" ? documentId() : "nameLower";
  const c: QueryConstraint[] = [];
  if (spec.ownerEmail) c.push(where("ownerEmail", "==", spec.ownerEmail));
  if (spec.start !== undefined) c.push(where(field, ">=", spec.start));
  if (spec.end !== undefined) c.push(where(field, "<", spec.end));
  c.push(orderBy(field), limit(spec.limit));
  return c;
}

export async function fetchCompanies(filter: CompanyFilter, userEmail: string): Promise<Company[]> {
  const col = collection(getDb(), "companies");
  const lists = await Promise.all(
    companiesQuery(filter, userEmail).map(async (spec) => {
      const snap = await getDocs(query(col, ...constraintsFor(spec)));
      return snap.docs.map((d) => ({ ...(d.data() as Company), domain: d.id }));
    }),
  );
  return mergeCompanyResults(lists).slice(0, PAGE_SIZE);
}
