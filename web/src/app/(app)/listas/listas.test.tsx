import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { email: "ana@startrh.io", name: "Ana", role: "sdr" } }),
}));
vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  orderBy: vi.fn(),
  limit: vi.fn(),
  onSnapshot: () => () => {},
}));
const summary = vi.fn(async () => ({ data: { month: "2026-12", emailRemaining: 10, emailCost: 1 } }));
const submit = vi.fn(async () => ({ data: { jobId: "j1" } }));
vi.mock("firebase/functions", () => ({
  httpsCallable: (_f: unknown, name: string) => (name === "getCreditSummary" ? summary : submit),
}));

import ListasPage from "./page";

const button = () => screen.getByRole("button", { name: "Enviar lista" }) as HTMLButtonElement;

describe("Listas: credit warning", () => {
  beforeEach(() => {
    summary.mockClear();
    submit.mockClear();
  });

  it("shows the estimate and the budget left; within budget sends without confirmation", async () => {
    render(<ListasPage />);
    fireEvent.change(screen.getByLabelText("Domínios"), { target: { value: "a.com.br\nb.com.br" } });
    expect(await screen.findByText(/restam 10 créditos de e-mail em 2026-12/)).toBeTruthy();
    expect(screen.getByText(/até ~6 créditos/)).toBeTruthy();
    expect(screen.queryByText(/passa do saldo/)).toBeNull();
    expect(button().disabled).toBe(false);
  });

  it("over budget: pt-BR warning and a confirm checkbox required before sending", async () => {
    render(<ListasPage />);
    fireEvent.change(screen.getByLabelText("Domínios"), { target: { value: "a.com.br\nb.com.br\nc.com.br\nd.com.br" } });
    expect(await screen.findByText(/passa do saldo de créditos do mês/)).toBeTruthy();
    expect(screen.getByText(/até ~12 créditos/)).toBeTruthy();
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Entendo e quero enviar mesmo assim"));
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  });
});
