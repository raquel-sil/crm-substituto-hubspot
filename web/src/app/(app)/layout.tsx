"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { Nav } from "@/components/Nav";
import { NotificationsBell } from "@/components/NotificationsBell";
import { ReplyPopup } from "@/components/ReplyPopup";
import { useAuth } from "@/lib/auth-context";

export default function AppLayout({ children }: { children: ReactNode }) {
  const { user, loading, signOut } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading && !user) router.replace("/login");
  }, [loading, user, router]);

  if (loading || !user) {
    return <p className="p-6 text-sm text-zinc-500">Carregando...</p>;
  }

  return (
    <div className="flex min-h-screen">
      <aside className="w-56 border-r">
        <div className="p-4 font-semibold">CRM StartRH</div>
        <Nav />
      </aside>
      <div className="flex flex-1 flex-col">
        <header className="flex items-center justify-end gap-4 border-b p-3 text-sm">
          <NotificationsBell />
          <span>{user.name}</span>
          <button type="button" onClick={() => void signOut()} className="rounded px-3 py-2 hover:bg-black/5">
            Sair
          </button>
        </header>
        <ReplyPopup />
        <main className="flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
