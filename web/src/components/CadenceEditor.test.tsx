import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));
const callable = vi.fn<(data?: unknown) => Promise<{ data: unknown }>>();
const httpsCallable = vi.fn<(f: unknown, name: string) => typeof callable>(() => callable);
vi.mock("firebase/functions", () => ({ httpsCallable: (f: unknown, name: string) => httpsCallable(f, name) }));

import { CadenceEditor } from "./CadenceEditor";

const fillEmail = () => {
  fireEvent.change(screen.getByLabelText("Nome da cadência"), { target: { value: "Outbound RH" } });
  fireEvent.change(screen.getByLabelText("Assunto do passo 1"), { target: { value: "Oi {{primeiro_nome}}" } });
  fireEvent.change(screen.getByLabelText("Mensagem do passo 1"), { target: { value: "Tudo bem na {{empresa}}?" } });
};

describe("CadenceEditor", () => {
  beforeEach(() => {
    callable.mockReset();
    callable.mockResolvedValue({ data: { cadenceId: "c1" } });
    httpsCallable.mockClear();
  });

  it("creates a cadence sending only valid, normalized steps", async () => {
    const onSaved = vi.fn();
    render(<CadenceEditor onSaved={onSaved} />);
    fillEmail();
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "createCadence");
    expect(callable).toHaveBeenCalledWith({
      name: "Outbound RH",
      steps: [{ channel: "email", delayBusinessDays: 0, subject: "Oi {{primeiro_nome}}", body: "Tudo bem na {{empresa}}?" }],
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith("c1"));
  });

  it("does not call the server when a step is invalid", async () => {
    render(<CadenceEditor />);
    fireEvent.change(screen.getByLabelText("Nome da cadência"), { target: { value: "X" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Passo 1");
    expect(callable).not.toHaveBeenCalled();
  });

  it("blocks unknown template variables locally", () => {
    render(<CadenceEditor />);
    fillEmail();
    fireEvent.change(screen.getByLabelText("Mensagem do passo 1"), { target: { value: "Oi {{x}}" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect(screen.getByRole("alert").textContent).toContain("Variável desconhecida: {{x}}");
    expect(callable).not.toHaveBeenCalled();
  });

  it("shows the server error", async () => {
    callable.mockRejectedValueOnce({ code: "functions/invalid-argument", message: "Passo 1: canal inválido" });
    render(<CadenceEditor />);
    fillEmail();
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Passo 1: canal inválido");
  });

  it("shows a rendered preview with sample data", () => {
    render(<CadenceEditor />);
    fillEmail();
    expect(screen.getByText("Oi Ana")).toBeTruthy();
    expect(screen.getByText("Tudo bem na Acme?")).toBeTruthy();
    expect(screen.getByText("{{primeiro_nome}}", { selector: "code" })).toBeTruthy();
  });

  it("update sends only the name when steps are unchanged", async () => {
    callable.mockResolvedValue({ data: { version: 1, newVersion: false } });
    render(
      <CadenceEditor
        cadenceId="c9"
        initial={{ name: "Velha", steps: [{ channel: "linkedin_invite", delayBusinessDays: 0, body: "" }] }}
      />,
    );
    expect(screen.queryByLabelText("Mensagem do passo 1")).toBeNull();
    fireEvent.change(screen.getByLabelText("Nome da cadência"), { target: { value: "Nova" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "updateCadence");
    expect(callable).toHaveBeenCalledWith({ cadenceId: "c9", name: "Nova" });
    expect((await screen.findByRole("status")).textContent).not.toContain("versão anterior");
  });

  it("update sends steps when changed and mentions the previous version", async () => {
    callable.mockResolvedValue({ data: { version: 2, newVersion: true } });
    render(
      <CadenceEditor
        cadenceId="c9"
        initial={{ name: "Velha", steps: [{ channel: "email", delayBusinessDays: 0, subject: "A", body: "B" }] }}
      />,
    );
    fireEvent.change(screen.getByLabelText("Mensagem do passo 1"), { target: { value: "C" } });
    fireEvent.click(screen.getByRole("button", { name: "Salvar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledTimes(1));
    expect(callable).toHaveBeenCalledWith({
      cadenceId: "c9",
      name: "Velha",
      steps: [{ channel: "email", delayBusinessDays: 0, subject: "A", body: "C" }],
    });
    expect((await screen.findByRole("status")).textContent).toContain("versão anterior");
  });

  it("read-only mode disables the form and hides Salvar", () => {
    render(<CadenceEditor cadenceId="c9" readOnly initial={{ name: "Velha", steps: [{ channel: "email", delayBusinessDays: 0, subject: "A", body: "B" }] }} />);
    expect(screen.getByLabelText("Nome da cadência").matches(":disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Salvar" })).toBeNull();
  });

  it("offers thread option only for an email after an email", () => {
    render(<CadenceEditor />);
    expect(screen.queryByLabelText("Responder na mesma conversa do e-mail anterior (passo 1)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Adicionar passo" }));
    expect(screen.getByLabelText("Responder na mesma conversa do e-mail anterior (passo 2)")).toBeTruthy();
  });
});
