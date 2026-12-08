import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));

interface Listener {
  constraints: Array<{ field: string; op: string; value: unknown }>;
  next: (snap: unknown) => void;
}
const listeners: Listener[] = [];
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  orderBy: (field: string) => ({ field, op: "orderBy", value: null }),
  query: (_c: unknown, ...constraints: Listener["constraints"]) => ({ constraints }),
  doc: (_db: unknown, path: string) => ({ path }),
  getDoc: async (ref: { path: string }) => ({
    exists: () => true,
    data: () => (ref.path.startsWith("contacts/") ? { firstName: "Maria", lastName: "Souza" } : { name: "Acme Ltda" }),
  }),
  onSnapshot: (q: { constraints: Listener["constraints"] }, next: Listener["next"]) => {
    listeners.push({ constraints: q.constraints, next });
    return () => {};
  },
}));

const callable = vi.fn<(data?: unknown) => Promise<{ data: unknown }>>();
const httpsCallable = vi.fn<(f: unknown, name: string) => typeof callable>(() => callable);
vi.mock("firebase/functions", () => ({ httpsCallable: (f: unknown, name: string) => httpsCallable(f, name) }));

let user = { email: "sdr@startrh.io", name: "Sdr", role: "sdr" as "sdr" | "master" };
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user }) }));

import { ReplyPopup } from "./ReplyPopup";

const alertDoc = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  data: () => ({
    ownerEmail: "sdr@startrh.io",
    contactId: "c1",
    companyDomain: "acme.com",
    channel: "email",
    text: "Mensagem longa do lead",
    status: "pending",
    escalatedAt: null,
    createdAt: { toMillis: () => 1 },
    ...over,
  }),
});
// Like Firestore, a listener only receives the documents its status constraint matches.
const emit = (l: Listener, docs: ReturnType<typeof alertDoc>[]) => {
  const c = l.constraints.find((x) => x.field === "status");
  const allowed = c ? ([] as unknown[]).concat(c.value) : null;
  act(() => l.next({ docs: docs.filter((d) => !allowed || allowed.includes(d.data().status)) }));
};
const own = () => listeners.find((l) => l.constraints.some((c) => c.field === "ownerEmail"))!;
const escalated = () => listeners.find((l) => !l.constraints.some((c) => c.field === "ownerEmail"));

function mockScroll(clientHeight: number, scrollHeight: number) {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(clientHeight);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(scrollHeight);
}

describe("ReplyPopup", () => {
  beforeEach(() => {
    listeners.length = 0;
    callable.mockReset();
    callable.mockResolvedValue({ data: { ok: true } });
    httpsCallable.mockClear();
    vi.restoreAllMocks();
    user = { email: "sdr@startrh.io", name: "Sdr", role: "sdr" };
  });

  it("shows nothing without pending alerts", () => {
    render(<ReplyPopup />);
    emit(own(), []);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the contact and company names, not ids or the domain", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    await screen.findByText("Maria Souza");
    expect(screen.getByText("Acme Ltda")).toBeTruthy();
  });

  it("follows the app theme: no hard-coded light colors on the dialog, the reading box or the band", async () => {
    user = { email: "master@startrh.io", name: "M", role: "master" };
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1", { ownerEmail: "master@startrh.io" })]);
    emit(escalated()!, [alertDoc("b1", { ownerEmail: "ana@startrh.io", escalatedAt: { toMillis: () => 5 } })]);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("bg-background");
    expect(dialog.className).toContain("text-foreground");
    expect(dialog.className).not.toContain("bg-white");
    expect(screen.getByTestId("reply-text").className).not.toContain("bg-zinc-50");
    const band = screen.getByText("Respostas sem retorno").parentElement!;
    expect(band.className).toContain("text-foreground");
    expect(band.className).not.toMatch(/bg-amber-50/);
  });

  it("blocks the actions until the message is scrolled to the end", async () => {
    mockScroll(100, 500);
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1"), alertDoc("a2")]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("1 de 2")).toBeTruthy();
    expect(await within(dialog).findByText(/Maria Souza/)).toBeTruthy();
    const btn = within(dialog).getByRole("button", { name: "Responder" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.scroll(within(dialog).getByTestId("reply-text"), { target: { scrollTop: 100 } });
    expect(btn.disabled).toBe(true);
    fireEvent.scroll(within(dialog).getByTestId("reply-text"), { target: { scrollTop: 396 } });
    expect(btn.disabled).toBe(false);
  });

  it("counts a short message without scroll as read", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    const btn = (await screen.findByRole("button", { name: "Responder" })) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  it("does not close on Escape", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /fechar/i })).toBeNull();
  });

  it("requires the reply text", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Responder" }));
    fireEvent.click(screen.getByRole("button", { name: "Enviar resposta" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Escreva a resposta");
    expect(callable).not.toHaveBeenCalled();
  });

  it("sends the reply through the callable", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "Olá!" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar resposta" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ alertId: "a1", text: "Olá!" }));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "answerReplyAlert");
  });

  it("requires a note for phone handling", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Tratei por telefone" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Escreva a nota");
    expect(callable).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Nota"), { target: { value: "Falei com ele" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ alertId: "a1", note: "Falei com ele" }));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "handleReplyByPhone");
  });

  it("reclassifies with the chosen category", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Reclassificar" }));
    fireEvent.click(screen.getByRole("button", { name: "Ausência" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ alertId: "a1", category: "ausencia" }));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "reclassifyReplyAlert");
  });

  it("shows a callable error in pt-BR", async () => {
    callable.mockRejectedValueOnce({ code: "functions/failed-precondition", message: "Este alerta já foi tratado" });
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "Olá!" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar resposta" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Este alerta já foi tratado");
  });

  it("keeps the modal, the error and the draft when the claim moves the alert away and the callable fails", async () => {
    mockScroll(100, 500);
    callable.mockImplementationOnce(async () => {
      emit(own(), [alertDoc("a1", { status: "answering" })]);
      await new Promise((r) => setTimeout(r, 10));
      emit(own(), [alertDoc("a1")]);
      throw { code: "functions/internal", message: "Não foi possível enviar a resposta: falha" };
    });
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.scroll(await screen.findByTestId("reply-text"), { target: { scrollTop: 396 } });
    fireEvent.click(screen.getByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "Olá!" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar resposta" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Não foi possível enviar a resposta");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByLabelText("Resposta") as HTMLTextAreaElement).value).toBe("Olá!");
    expect((screen.getByRole("button", { name: "Responder" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the pt-BR fallback when an internal error carries only INTERNAL", async () => {
    callable.mockRejectedValueOnce({ code: "functions/internal", message: "INTERNAL" });
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1")]);
    fireEvent.click(await screen.findByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "Olá!" } });
    fireEvent.click(screen.getByRole("button", { name: "Enviar resposta" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Ocorreu um erro. Tente novamente.");
  });

  it("shows a sending state with disabled actions while the alert is answering", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1", { status: "answering" })]);
    expect(await screen.findByText("Enviando…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Responder" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the selected alert and its draft when an earlier alert returns to the queue", async () => {
    render(<ReplyPopup />);
    emit(own(), [alertDoc("a1", { createdAt: { toMillis: () => 1 } }), alertDoc("b1", { createdAt: { toMillis: () => 2 } })]);
    fireEvent.click(await screen.findByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "rascunho A" } });
    emit(own(), [alertDoc("b1", { createdAt: { toMillis: () => 2 } })]);
    fireEvent.click(screen.getByRole("button", { name: "Responder" }));
    fireEvent.change(screen.getByLabelText("Resposta"), { target: { value: "rascunho B" } });
    emit(own(), [alertDoc("a1", { createdAt: { toMillis: () => 1 } }), alertDoc("b1", { createdAt: { toMillis: () => 2 } })]);
    expect((screen.getByLabelText("Resposta") as HTMLTextAreaElement).value).toBe("rascunho B");
    emit(own(), [alertDoc("a1", { createdAt: { toMillis: () => 1 } })]);
    fireEvent.click(screen.getByRole("button", { name: "Responder" }));
    expect((screen.getByLabelText("Resposta") as HTMLTextAreaElement).value).toBe("rascunho A");
  });

  it("queries only the signed-in user's pending alerts and has no escalated query for an SDR", () => {
    render(<ReplyPopup />);
    expect(own().constraints).toEqual(
      expect.arrayContaining([
        { field: "ownerEmail", op: "==", value: "sdr@startrh.io" },
        { field: "status", op: "in", value: ["pending", "answering", "reclassifying"] },
      ]),
    );
    expect(escalated()).toBeUndefined();
  });

  it("shows the master the escalated alerts of others in a band that opens the modal", async () => {
    user = { email: "master@startrh.io", name: "Master", role: "master" };
    render(<ReplyPopup />);
    emit(own(), []);
    expect(screen.queryByText("Respostas sem retorno")).toBeNull();
    emit(escalated()!, [
      alertDoc("e1", { ownerEmail: "sdr@startrh.io", escalatedAt: { toMillis: () => 5 } }),
      alertDoc("e2", { ownerEmail: "sdr@startrh.io", escalatedAt: null }),
    ]);
    expect(await screen.findByText("Respostas sem retorno")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByRole("button", { name: /Abrir/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Abrir/ }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });
});
