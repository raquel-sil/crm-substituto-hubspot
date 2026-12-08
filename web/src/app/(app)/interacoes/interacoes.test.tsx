import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));

interface Constraint {
  field: string;
  op: string;
  value: unknown;
}
interface Listener {
  collection: string;
  constraints: Constraint[];
  next: (snap: unknown) => void;
}
const listeners: Listener[] = [];
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ name }),
  where: (field: string, op: string, value: unknown) => ({ field, op, value }),
  orderBy: (field: string, dir?: string) => ({ field, op: "orderBy", value: dir ?? "asc" }),
  limit: (n: number) => ({ field: "", op: "limit", value: n }),
  query: (c: { name: string }, ...constraints: Constraint[]) => ({ collection: c.name, constraints }),
  doc: (_db: unknown, path: string) => ({ path }),
  getDoc: async (ref: { path: string }) => ({
    exists: () => true,
    data: () => (ref.path.startsWith("contacts/") ? { firstName: "Maria", lastName: "Souza" } : { name: "Acme SA" }),
  }),
  onSnapshot: (q: { collection: string; constraints: Constraint[] }, next: Listener["next"]) => {
    listeners.push({ collection: q.collection, constraints: q.constraints, next });
    return () => {};
  },
}));

const callable = vi.fn<(data?: unknown) => Promise<{ data: unknown }>>(async () => ({ data: { ok: true } }));
vi.mock("firebase/functions", () => ({ httpsCallable: () => callable }));
const auth = vi.hoisted(() => ({ role: "sdr" as "sdr" | "master" }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { email: "ana@startrh.io", name: "Ana", role: auth.role } }) }));

import InteracoesPage from "./page";
import TarefasPage from "../tarefas/page";

const last = (collection: string) => listeners.filter((l) => l.collection === collection).at(-1)!;
const has = (l: Listener, field: string) => l.constraints.find((c) => c.field === field);
const ts = (ms: number) => ({ toDate: () => new Date(ms), toMillis: () => ms });

const interaction = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  data: () => ({
    at: ts(Date.UTC(2026, 11, 10, 15, 0)),
    kind: "email_sent",
    channel: "email",
    contactId: "c1",
    companyDomain: "acme.com",
    ownerEmail: "ana@startrh.io",
    description: "Enviou o e-mail 1 da cadência Varejo",
    weak: false,
    suspectedBot: false,
    ...over,
  }),
});

beforeEach(() => {
  listeners.length = 0;
  callable.mockClear();
  auth.role = "sdr";
});

describe("Interações", () => {
  it("'Meus leads' is checked by default and queries by ownerEmail, newest first, 50 per page", () => {
    render(<InteracoesPage />);
    expect((screen.getByLabelText("Meus leads") as HTMLInputElement).checked).toBe(true);
    const l = last("interactions");
    expect(has(l, "ownerEmail")).toMatchObject({ op: "==", value: "ana@startrh.io" });
    expect(has(l, "at")).toMatchObject({ op: "orderBy", value: "desc" });
    expect(has(l, "")).toMatchObject({ op: "limit", value: 50 });
  });

  it("switching to 'Todos' drops the ownerEmail filter", () => {
    render(<InteracoesPage />);
    fireEvent.click(screen.getByLabelText("Todos"));
    const l = last("interactions");
    expect(has(l, "ownerEmail")).toBeUndefined();
    expect(has(l, "at")).toBeTruthy();
  });

  it("filters by channel, combined with the owner filter", () => {
    render(<InteracoesPage />);
    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "linkedin" } });
    const l = last("interactions");
    expect(has(l, "channel")).toMatchObject({ op: "==", value: "linkedin" });
    expect(has(l, "ownerEmail")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "" } });
    expect(has(last("interactions"), "channel")).toBeUndefined();
  });

  it("'Todos' combined with a channel filters by channel only", () => {
    render(<InteracoesPage />);
    fireEvent.click(screen.getByLabelText("Todos"));
    fireEvent.change(screen.getByLabelText("Canal"), { target: { value: "email" } });
    const l = last("interactions");
    expect(has(l, "ownerEmail")).toBeUndefined();
    expect(has(l, "channel")).toMatchObject({ op: "==", value: "email" });
    expect(has(l, "at")).toMatchObject({ op: "orderBy", value: "desc" });
  });

  it("shows time, contact, company and description; weak and suspected-bot rows are gray", async () => {
    render(<InteracoesPage />);
    act(() =>
      last("interactions").next({
        docs: [
          interaction("i1"),
          interaction("i2", { weak: true, description: "Abriu o e-mail 1" }),
          interaction("i3", { suspectedBot: true, description: "Clicou no link" }),
        ],
      }),
    );
    expect(await screen.findAllByText("Maria Souza")).toHaveLength(3);
    expect(screen.getAllByText("Acme SA")).toHaveLength(3);
    expect(screen.getByText("Enviou o e-mail 1 da cadência Varejo")).toBeTruthy();
    expect(screen.getAllByText(/10\/12\/2026/).length).toBe(3);
    expect(screen.getByText("Abriu o e-mail 1").closest("li")!.className).toContain("text-zinc-400");
    expect(screen.getByText(/Clicou no link/).closest("li")!.className).toContain("text-zinc-400");
    expect(screen.getByText(/possível clique automático/i)).toBeTruthy();
    expect(screen.getByText("Enviou o e-mail 1 da cadência Varejo").closest("li")!.className).not.toContain("text-zinc-400");
  });

  it("'Carregar mais' raises the limit by 50 when the page is full", () => {
    render(<InteracoesPage />);
    const docs = Array.from({ length: 50 }, (_, i) => interaction(`i${i}`));
    act(() => last("interactions").next({ docs }));
    fireEvent.click(screen.getByRole("button", { name: "Carregar mais" }));
    expect(has(last("interactions"), "")).toMatchObject({ value: 100 });
  });
});

const taskDoc = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  data: () => ({
    ownerEmail: "ana@startrh.io",
    contactId: "c1",
    companyDomain: "acme.com",
    kind: "call",
    instructions: "Ligar para a Maria",
    dueAt: ts(Date.now() + 86_400_000),
    status: "open",
    ...over,
  }),
});

describe("Tarefas", () => {
  it("lists the SDR's open tasks by due date and highlights overdue ones", async () => {
    render(<TarefasPage />);
    const l = last("sdrTasks");
    expect(has(l, "ownerEmail")).toMatchObject({ value: "ana@startrh.io" });
    expect(has(l, "status")).toMatchObject({ value: "open" });
    expect(has(l, "dueAt")).toMatchObject({ op: "orderBy" });
    act(() =>
      l.next({
        docs: [
          taskDoc("t1", { dueAt: ts(Date.now() - 86_400_000), instructions: "Atrasada" }),
          taskDoc("t2", { instructions: "No prazo" }),
        ],
      }),
    );
    expect((await screen.findByText("Atrasada")).closest("li")!.className).toContain("border-red");
    expect(screen.getByText("No prazo").closest("li")!.className).not.toContain("border-red");
  });

  it("an SDR sees no 'Minhas / Todas' toggle", () => {
    render(<TarefasPage />);
    expect(screen.queryByLabelText("Todas")).toBeNull();
    expect(screen.queryByLabelText("Minhas")).toBeNull();
  });

  it("the master gets 'Minhas' by default; 'Todas' drops the owner filter and shows each owner", async () => {
    auth.role = "master";
    render(<TarefasPage />);
    expect((screen.getByLabelText("Minhas") as HTMLInputElement).checked).toBe(true);
    expect(has(last("sdrTasks"), "ownerEmail")).toMatchObject({ op: "==", value: "ana@startrh.io" });
    fireEvent.click(screen.getByLabelText("Todas"));
    const l = last("sdrTasks");
    expect(has(l, "ownerEmail")).toBeUndefined();
    expect(has(l, "status")).toMatchObject({ value: "open" });
    expect(has(l, "dueAt")).toMatchObject({ op: "orderBy" });
    act(() => l.next({ docs: [taskDoc("t1", { ownerEmail: "bia@startrh.io" })] }));
    expect(await screen.findByText("bia@startrh.io")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Minhas"));
    expect(has(last("sdrTasks"), "ownerEmail")).toMatchObject({ value: "ana@startrh.io" });
  });

  it("clears the error once a snapshot succeeds", async () => {
    callable.mockRejectedValueOnce({ code: "functions/permission-denied" });
    render(<TarefasPage />);
    act(() => last("sdrTasks").next({ docs: [taskDoc("t1")] }));
    fireEvent.click(await screen.findByRole("button", { name: "Pular" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    act(() => last("sdrTasks").next({ docs: [] }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("completing a call requires a note; then calls completeSdrTask", async () => {
    render(<TarefasPage />);
    act(() => last("sdrTasks").next({ docs: [taskDoc("t1")] }));
    fireEvent.click(await screen.findByRole("button", { name: "Concluir" }));
    const confirm = screen.getByRole("button", { name: "Confirmar" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Nota"), { target: { value: "Falei com ela" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(callable).toHaveBeenCalledWith({ taskId: "t1", outcome: "done", note: "Falei com ela" }),
    );
  });

  it("a non-call task completes with an optional note", async () => {
    render(<TarefasPage />);
    act(() => last("sdrTasks").next({ docs: [taskDoc("t2", { kind: "task" })] }));
    fireEvent.click(await screen.findByRole("button", { name: "Concluir" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirmar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ taskId: "t2", outcome: "done", note: "" }));
  });

  it("'Pular' calls completeSdrTask with skipped and shows a server error in pt-BR", async () => {
    callable.mockRejectedValueOnce({ code: "functions/failed-precondition", message: "Esta tarefa já foi concluída" });
    render(<TarefasPage />);
    act(() => last("sdrTasks").next({ docs: [taskDoc("t1")] }));
    fireEvent.click(await screen.findByRole("button", { name: "Pular" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ taskId: "t1", outcome: "skipped" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Esta tarefa já foi concluída");
  });
});
