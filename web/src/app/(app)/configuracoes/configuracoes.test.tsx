import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { email: "comercial@startrh.io", name: "Master", role: "master" } }),
}));
vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));
vi.mock("firebase/firestore", () => ({
  doc: () => ({ kind: "doc" }),
  collection: () => ({ kind: "collection" }),
  where: () => ({}),
  query: () => ({ kind: "query" }),
  onSnapshot: (ref: { kind: string }, cb: (s: unknown) => void) => {
    if (ref.kind === "query") cb({ docs: [{ id: "cad1", data: () => ({ name: "Cadência RH" }) }] });
    else cb({ exists: () => true, data: () => DEFAULT_SETTINGS });
    return () => {};
  },
}));
const callable = vi.fn<(data?: unknown) => Promise<{ data: { ok: boolean } }>>(async () => ({ data: { ok: true } }));
const httpsCallable = vi.fn<(f: unknown, name: string, opts?: unknown) => typeof callable>(() => callable);
vi.mock("firebase/functions", () => ({
  httpsCallable: (f: unknown, name: string, opts?: unknown) => httpsCallable(f, name, opts),
}));

import ConfiguracoesPage from "./page";

describe("Configurações", () => {
  beforeEach(() => {
    callable.mockClear();
    httpsCallable.mockClear();
  });

  it("shows the fixed location text with no editable control", () => {
    render(<ConfiguracoesPage />);
    const text = screen.getByText("Localização: Brasil (fixo)");
    expect(text.closest("input, select, textarea")).toBeNull();
    expect(screen.queryByLabelText(/localização/i)).toBeNull();
  });

  it("sends only the changed fields to updateSettings", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Meta diária de leads"), { target: { value: "45" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "updateSettings", undefined);
    expect(callable).toHaveBeenCalledWith({ dailyLeadTarget: 45 });
  });

  it("replaces creditCost whole when one part changes", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Custo por crédito de telefone"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(callable).toHaveBeenCalledWith({ creditCost: { email: 1, phone: 10 } });
  });

  it("an empty number field blocks the save with a pt-BR message (no NaN sent)", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText(/Teto mensal de créditos/), { target: { value: "" } });
    expect(screen.getByText("Preencha este campo com um número.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "Preencha todos os campos numéricos antes de salvar.",
    );
    expect(callable).not.toHaveBeenCalled();
  });

  it("shows the server message of a rejected save", async () => {
    callable.mockRejectedValueOnce({ code: "functions/invalid-argument", message: "phoneReserve não pode exceder monthlyCreditCap" });
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Reserva de telefone"), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "phoneReserve não pode exceder monthlyCreditCap");
  });

  it("Rodar busca agora uses a 560 s timeout and shows Buscando…", async () => {
    let finish: (v: { data: { ok: boolean } }) => void = () => {};
    callable.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    render(<ConfiguracoesPage />);
    fireEvent.click(screen.getByRole("button", { name: "Rodar busca agora" }));
    expect(await screen.findByRole("button", { name: "Buscando…" })).toBeTruthy();
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "runApolloSearchNow", { timeout: 560_000 });
    finish({ data: { ok: true } });
    expect(await screen.findByRole("button", { name: "Rodar busca agora" })).toBeTruthy();
  });

  it("sends only limits, as a whole object, when only one limit changed", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Convites por dia"), { target: { value: "20" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(callable).toHaveBeenCalledWith({ limits: { ...DEFAULT_SETTINGS.limits, invitesPerDay: 20 } });
  });

  it("sends businessHours whole and the default cadence as an id", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Início do horário comercial"), { target: { value: "08:00" } });
    fireEvent.change(screen.getByLabelText("Cadência padrão do rodízio"), { target: { value: "cad1" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(callable).toHaveBeenCalledWith({
      businessHours: { start: "08:00", end: "18:00" },
      defaultCadenceId: "cad1",
    });
  });

  it("sends scalar engine fields and the Gemini model", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Dias úteis de espera por conexão"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText("Modelo do Gemini"), { target: { value: "gemini-x" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(callable).toHaveBeenCalledWith({ connectionWaitBusinessDays: 12, geminiModel: "gemini-x" });
  });

  it("Registrar webhooks do Unipile calls registerUnipileWebhooks and reports", async () => {
    callable.mockResolvedValueOnce({ data: { created: ["a", "b"], existing: ["c"] } } as never);
    render(<ConfiguracoesPage />);
    fireEvent.click(screen.getByRole("button", { name: "Registrar webhooks do Unipile" }));
    await waitFor(() => expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "registerUnipileWebhooks", undefined));
    expect(await screen.findByText("Webhooks registrados: 2 criados, 1 já existiam.")).toBeTruthy();
  });

  it("blocks the save when min spacing exceeds max spacing", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Espaçamento mínimo entre ações (segundos)"), { target: { value: "900" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect((await screen.findByRole("alert")).textContent).toBe("O espaçamento mínimo não pode ser maior que o máximo.");
    expect(callable).not.toHaveBeenCalled();
  });

  it("blocks the save when business hours start is not before the end", async () => {
    render(<ConfiguracoesPage />);
    fireEvent.change(screen.getByLabelText("Início do horário comercial"), { target: { value: "19:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect((await screen.findByRole("alert")).textContent).toBe("O início do horário comercial deve ser anterior ao fim.");
    expect(callable).not.toHaveBeenCalled();
  });
});
