"use client";

import Link from "next/link";
import { useAuth } from "@/lib/auth-context";

const COMMON = [
  { href: "/empresas", label: "Empresas" },
  { href: "/listas", label: "Listas de domínios" },
  { href: "/cadencias", label: "Cadências" },
  { href: "/interacoes", label: "Interações" },
  { href: "/tarefas", label: "Tarefas" },
  { href: "/contas", label: "Minhas contas" },
];
const MASTER_ONLY = [
  { href: "/configuracoes", label: "Configurações" },
  { href: "/equipe", label: "Equipe" },
  { href: "/creditos", label: "Créditos" },
  { href: "/migracao", label: "Migração HubSpot" },
];

export function Nav() {
  const { user } = useAuth();
  const items = user?.role === "master" ? [...COMMON, ...MASTER_ONLY] : COMMON;
  return (
    <nav className="flex flex-col gap-1 p-4">
      {items.map((i) => (
        <Link key={i.href} href={i.href} className="rounded px-3 py-2 text-sm hover:bg-black/5">
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
