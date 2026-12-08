"use client";

import type { ReactNode } from "react";
import { useAuth } from "@/lib/auth-context";

export function RequireMaster({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== "master") {
    return <p className="p-6 text-sm text-red-700">Acesso restrito ao master</p>;
  }
  return <>{children}</>;
}
