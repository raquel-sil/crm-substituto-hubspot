"use client";

import { doc, getDoc } from "firebase/firestore";
import { useEffect, useState } from "react";
import { getDb } from "@/lib/firebase";

const cache = new Map<string, Promise<string | null>>();

/** Reads one document's display name once per page load (rows of a feed repeat the same leads). */
function nameOf(path: string, pick: (d: Record<string, unknown>) => string): Promise<string | null> {
  let p = cache.get(path);
  if (!p) {
    p = getDoc(doc(getDb(), path))
      .then((s) => (s.exists() ? pick(s.data() as Record<string, unknown>).trim() || null : null))
      .catch(() => null);
    cache.set(path, p);
  }
  return p;
}

function useName(path: string, pick: (d: Record<string, unknown>) => string, fallback: string): string {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void nameOf(path, pick).then((n) => live && setName(n));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);
  return name ?? fallback;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function ContactName({ contactId }: { contactId: string }) {
  const name = useName(
    `contacts/${contactId}`,
    (d) => `${str(d.firstName)} ${str(d.lastName)}`,
    "Contato",
  );
  return <span>{name}</span>;
}

export function CompanyName({ domain }: { domain: string }) {
  const name = useName(`companies/${domain}`, (d) => str(d.name), domain);
  return <span>{name}</span>;
}
