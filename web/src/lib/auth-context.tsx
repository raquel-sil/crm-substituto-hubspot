"use client";

import {
  type Auth,
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut as fbSignOut,
} from "firebase/auth";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Role } from "@crm/shared";
import { getFirebaseAuth } from "@/lib/firebase";

export interface SessionUser {
  email: string;
  name: string;
  role: Role;
}

interface AuthValue {
  user: SessionUser | null;
  loading: boolean;
  /** pt-BR reason the last sign-in did not result in a session (shown on /login). */
  authError: string | null;
  signIn(): Promise<void>;
  signOut(): Promise<void>;
}

const ALLOWED_DOMAIN = "startrh.io";
export const WRONG_ACCOUNT_MESSAGE = `Use sua conta @${ALLOWED_DOMAIN} para entrar.`;
export const SIGN_IN_FAILED_MESSAGE = `Não foi possível entrar. Use sua conta @${ALLOWED_DOMAIN} e tente novamente.`;
const AuthContext = createContext<AuthValue | null>(null);

function isRole(v: unknown): v is Role {
  return v === "sdr" || v === "master";
}

// With the emulators the popup cannot complete inside the in-app browser, so sign-in uses a
// full-page redirect there; production keeps the popup.
const redirectSignIn = (): boolean => process.env.NEXT_PUBLIC_USE_EMULATORS === "1";

// getRedirectResult is read once per page load: a second call (React dev mode runs effects
// twice) returns null and would hide the error.
let redirectOutcome: Promise<unknown> | null = null;
function readRedirectResult(auth: Auth): Promise<unknown> {
  redirectOutcome ??= getRedirectResult(auth);
  return redirectOutcome;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    const auth = getFirebaseAuth();
    let cancelled = false;
    if (redirectSignIn()) {
      // Errors of a redirect sign-in (e.g. rejected by the blocking function) surface here.
      readRedirectResult(auth).catch(() => {
        if (!cancelled) setAuthError(SIGN_IN_FAILED_MESSAGE);
      });
    }
    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (!fbUser) {
        if (!cancelled) {
          setUser(null);
          setLoading(false);
        }
        return;
      }
      const email = (fbUser.email ?? "").toLowerCase();
      let role: unknown;
      try {
        role = (await fbUser.getIdTokenResult()).claims.role;
      } catch {
        role = undefined;
      }
      if (cancelled) return;
      if (!email.endsWith(`@${ALLOWED_DOMAIN}`) || !isRole(role)) {
        try {
          await fbSignOut(auth);
        } catch {
          // Still leave the app signed out below.
        } finally {
          if (!cancelled) {
            setAuthError(WRONG_ACCOUNT_MESSAGE);
            setUser(null);
            setLoading(false);
          }
        }
        return;
      }
      setAuthError(null);
      setUser({ email, name: fbUser.displayName ?? email, role });
      setLoading(false);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const value = useMemo<AuthValue>(
    () => ({
      user,
      loading,
      authError,
      async signIn() {
        setAuthError(null);
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ hd: ALLOWED_DOMAIN });
        if (redirectSignIn()) await signInWithRedirect(getFirebaseAuth(), provider);
        else await signInWithPopup(getFirebaseAuth(), provider);
      },
      async signOut() {
        await fbSignOut(getFirebaseAuth());
      },
    }),
    [user, loading, authError],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within <AuthProvider>");
  return ctx;
}
