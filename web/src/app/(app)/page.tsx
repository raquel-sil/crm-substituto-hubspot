"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** "/" has no content of its own: go to the companies list (the layout handles no session). */
export default function Home() {
  const router = useRouter();
  useEffect(() => {
    router.replace("/empresas");
  }, [router]);
  return <p className="text-sm text-zinc-500">Carregando...</p>;
}
