"use client";

import { collection, onSnapshot, query, where } from "firebase/firestore";
import { useEffect, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import { getDb } from "@/lib/firebase";

interface Item {
  id: string;
  message: string;
  read: boolean;
  createdAtMs: number;
}

export function NotificationsBell() {
  const { user } = useAuth();
  const email = user?.email;
  const [items, setItems] = useState<Item[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!email) return;
    // Rules only allow reading notifications addressed to the user, so the
    // query must filter on `to`. Sorted client-side (no composite index).
    const q = query(collection(getDb(), "notifications"), where("to", "==", email));
    return onSnapshot(q, (snap) => {
      const all = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          message: String(data.message ?? ""),
          read: Boolean(data.read),
          createdAtMs: data.createdAt?.toMillis?.() ?? 0,
        };
      });
      all.sort((a, b) => b.createdAtMs - a.createdAtMs);
      setItems(all);
    });
  }, [email]);

  const unread = items.filter((i) => !i.read).length;

  return (
    <div className="relative">
      <button
        type="button"
        aria-label="Notificações"
        onClick={() => setOpen((o) => !o)}
        className="relative rounded px-3 py-2 text-sm hover:bg-black/5"
      >
        Notificações
        {unread > 0 && (
          <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs text-white">{unread}</span>
        )}
      </button>
      {open && (
        <ul className="absolute right-0 z-10 mt-1 w-80 rounded border bg-white p-2 text-sm shadow">
          {items.length === 0 && <li className="p-2 text-zinc-500">Nenhuma notificação</li>}
          {items.slice(0, 10).map((i) => (
            <li key={i.id} className={`p-2 ${i.read ? "text-zinc-500" : "font-medium"}`}>
              {i.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
