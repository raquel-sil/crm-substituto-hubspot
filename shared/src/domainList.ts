import { normalizeDomain } from "./normalize";

/** Splits a pasted list (newline, comma or semicolon separated) into unique normalized domains. */
export function parseDomainList(raw: string): { domains: string[]; invalid: string[] } {
  const domains: string[] = [];
  const invalid: string[] = [];
  const seenDomains = new Set<string>();
  const seenInvalid = new Set<string>();
  for (const part of (raw ?? "").split(/[\n\r,;]+/)) {
    const token = part.trim();
    if (!token) continue;
    const d = normalizeDomain(token);
    if (d) {
      if (!seenDomains.has(d)) {
        seenDomains.add(d);
        domains.push(d);
      }
    } else if (!seenInvalid.has(token)) {
      seenInvalid.add(token);
      invalid.push(token);
    }
  }
  return { domains, invalid };
}
