"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { SIGN_IN_FAILED_MESSAGE, useAuth } from "@/lib/auth-context";

export default function LoginPage() {
  const { user, loading, authError, signIn } = useAuth();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && user) router.replace("/empresas");
  }, [loading, user, router]);

  async function handle() {
    setError(null);
    try {
      await signIn();
    } catch {
      setError(SIGN_IN_FAILED_MESSAGE);
    }
  }

  const message = error ?? authError;
  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-4">
      <h1 className="text-2xl font-semibold">CRM StartRH</h1>
      <button
        type="button"
        onClick={() => void handle()}
        className="rounded bg-black px-4 py-2 text-white"
      >
        Entrar com Google
      </button>
      {message && (
        <p role="alert" className="text-sm text-red-700">
          {message}
        </p>
      )}
    </main>
  );
}
