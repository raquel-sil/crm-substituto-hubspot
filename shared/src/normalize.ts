/** Normalizes a URL, domain or email into a bare lowercase domain, or null if invalid. */
export function normalizeDomain(input: string): string | null {
  let s = (input ?? "").trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0] ?? "";
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  s = s.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.+$/, "");
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return null;
  const tld = s.slice(s.lastIndexOf(".") + 1);
  return /^[a-z]{2,}$/.test(tld) ? s : null;
}

/** Extracts the lowercase /in/ profile slug from a LinkedIn URL. */
export function linkedinSlug(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.trim().match(/linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!m) return null;
  let slug = m[1]!;
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // keep raw slug
  }
  slug = slug.toLowerCase();
  return slug || null;
}

export function isBrazilLocation(country: string | null | undefined): boolean {
  if (!country) return false;
  return ["brazil", "brasil", "br"].includes(country.trim().toLowerCase());
}

export function dncKeys(c: { email?: string | null; linkedinSlug?: string | null }): string[] {
  const keys: string[] = [];
  const email = c.email?.trim().toLowerCase();
  if (email) keys.push(`email:${email}`);
  const slug = c.linkedinSlug?.trim().toLowerCase();
  if (slug) keys.push(`linkedin:${slug}`);
  return keys;
}
