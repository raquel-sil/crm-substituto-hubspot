import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push: replace }),
  usePathname: () => "/",
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

let authCallback: (u: unknown) => void = () => {};
const fbSignOut = vi.fn(() => Promise.resolve());
const signInWithPopup = vi.fn(async () => undefined);
const signInWithRedirect = vi.fn(async () => undefined);
const getRedirectResult = vi.fn(async (): Promise<unknown> => null);
vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: class {
    setCustomParameters = vi.fn();
  },
  onAuthStateChanged: (_auth: unknown, cb: (u: unknown) => void) => {
    authCallback = cb;
    return () => {};
  },
  signInWithPopup: () => signInWithPopup(),
  signInWithRedirect: () => signInWithRedirect(),
  getRedirectResult: () => getRedirectResult(),
  signOut: () => fbSignOut(),
}));
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  onSnapshot: () => () => {},
}));
vi.mock("@/lib/firebase", () => ({
  getFirebaseAuth: () => ({}),
  getDb: () => ({}),
}));

import AppLayout from "@/app/(app)/layout";
import Home from "@/app/(app)/page";
import LoginPage from "@/app/login/page";
import { AuthProvider } from "@/lib/auth-context";
import { RequireMaster } from "@/components/RequireMaster";

function fbUser(role: unknown, email = "ana@startrh.io") {
  return {
    email,
    displayName: "Ana",
    getIdTokenResult: () => Promise.resolve({ claims: { role } }),
  };
}

function renderShell() {
  return render(
    <AuthProvider>
      <AppLayout>
        <RequireMaster>
          <p>conteudo master</p>
        </RequireMaster>
      </AppLayout>
    </AuthProvider>,
  );
}

describe("auth shell", () => {
  beforeEach(() => {
    replace.mockClear();
    fbSignOut.mockClear();
    signInWithPopup.mockClear();
    signInWithRedirect.mockClear();
    getRedirectResult.mockReset();
    getRedirectResult.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_USE_EMULATORS;
  });

  it('"/" without a session goes to /login (not stuck on Carregando...)', async () => {
    render(
      <AuthProvider>
        <AppLayout>
          <Home />
        </AppLayout>
      </AuthProvider>,
    );
    authCallback(null);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
    expect(replace).not.toHaveBeenCalledWith("/empresas");
  });

  it('"/" with a session goes to /empresas', async () => {
    render(
      <AuthProvider>
        <AppLayout>
          <Home />
        </AppLayout>
      </AuthProvider>,
    );
    authCallback(fbUser("sdr"));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/empresas"));
  });

  it("login shows a pt-BR message when the signed-in account is rejected", async () => {
    render(
      <AuthProvider>
        <LoginPage />
      </AuthProvider>,
    );
    authCallback(fbUser("master", "x@gmail.com"));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Use sua conta @startrh.io para entrar.");
  });

  it("still finishes loading when signOut of a rejected account fails", async () => {
    fbSignOut.mockRejectedValueOnce(new Error("network"));
    renderShell();
    authCallback(fbUser(undefined));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
  });

  it("production signs in with a popup", async () => {
    render(
      <AuthProvider>
        <LoginPage />
      </AuthProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Entrar com Google" }));
    await waitFor(() => expect(signInWithPopup).toHaveBeenCalled());
    expect(signInWithRedirect).not.toHaveBeenCalled();
    expect(getRedirectResult).not.toHaveBeenCalled();
  });

  it("with emulators signs in with a redirect and reports redirect errors in pt-BR", async () => {
    process.env.NEXT_PUBLIC_USE_EMULATORS = "1";
    getRedirectResult.mockRejectedValueOnce(new Error("auth/internal-error"));
    render(
      <AuthProvider>
        <LoginPage />
      </AuthProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Não foi possível entrar. Use sua conta @startrh.io e tente novamente.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Entrar com Google" }));
    await waitFor(() => expect(signInWithRedirect).toHaveBeenCalled());
    expect(signInWithPopup).not.toHaveBeenCalled();
  });

  it("redirects to /login without a session", async () => {
    renderShell();
    authCallback(null);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
  });

  it("sdr: menu without Configurações and RequireMaster blocks", async () => {
    renderShell();
    authCallback(fbUser("sdr"));
    expect(await screen.findByText("Empresas")).toBeTruthy();
    expect(screen.getByText("Listas de domínios")).toBeTruthy();
    expect(screen.queryByText("Configurações")).toBeNull();
    expect(screen.getByText("Acesso restrito ao master")).toBeTruthy();
    expect(screen.queryByText("conteudo master")).toBeNull();
  });

  it("master: menu with Configurações and content visible", async () => {
    renderShell();
    authCallback(fbUser("master"));
    expect(await screen.findByText("Configurações")).toBeTruthy();
    for (const l of ["Equipe", "Créditos", "Migração HubSpot"]) {
      expect(screen.getByText(l)).toBeTruthy();
    }
    expect(screen.getByText("conteudo master")).toBeTruthy();
  });

  it("signs out users without a valid role", async () => {
    renderShell();
    authCallback(fbUser(undefined));
    await waitFor(() => expect(fbSignOut).toHaveBeenCalled());
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/login"));
  });

  it("signs out non-startrh.io emails", async () => {
    renderShell();
    authCallback(fbUser("master", "x@gmail.com"));
    await waitFor(() => expect(fbSignOut).toHaveBeenCalled());
  });
});
