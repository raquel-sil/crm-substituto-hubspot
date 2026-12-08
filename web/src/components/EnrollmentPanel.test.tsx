import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));

let enrollment: Record<string, unknown> | null = null;
vi.mock("firebase/firestore", () => ({
  doc: (_db: unknown, ...path: string[]) => ({ path: path.join("/") }),
  onSnapshot: (_ref: unknown, cb: (s: unknown) => void) => {
    cb({ exists: () => enrollment !== null, data: () => enrollment });
    return () => {};
  },
  getDoc: async () => ({ exists: () => true, data: () => ({ steps: new Array(8).fill({}) }) }),
}));

const callable = vi.fn<(data?: unknown) => Promise<{ data: unknown }>>();
const httpsCallable = vi.fn<(f: unknown, name: string) => typeof callable>(() => callable);
vi.mock("firebase/functions", () => ({ httpsCallable: (f: unknown, name: string) => httpsCallable(f, name) }));

let user = { email: "sdr@startrh.io", name: "Sdr", role: "sdr" as "sdr" | "master" };
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user }) }));

import { EnrollmentPanel } from "./EnrollmentPanel";

const contact = (over: Record<string, unknown> = {}) =>
  ({ id: "c1", ownerEmail: "sdr@startrh.io", activeEnrollmentId: null, ...over }) as never;
const cadences = [{ id: "cad1", name: "Cadência RH" }];
const active = (over: Record<string, unknown> = {}) => ({
  cadenceId: "cad1",
  cadenceName: "Cadência RH",
  version: 1,
  stepIndex: 2,
  status: "active",
  pauseReason: null,
  ...over,
});

describe("EnrollmentPanel", () => {
  beforeEach(() => {
    callable.mockReset();
    httpsCallable.mockClear();
    enrollment = null;
    user = { email: "sdr@startrh.io", name: "Sdr", role: "sdr" };
  });

  it("shows Inscrever to the owner and the master only", () => {
    const { unmount } = render(<EnrollmentPanel contact={contact()} cadences={cadences} />);
    expect(screen.getByRole("button", { name: "Inscrever" })).toBeTruthy();
    unmount();

    user = { email: "outro@startrh.io", name: "Outro", role: "sdr" };
    const other = render(<EnrollmentPanel contact={contact()} cadences={cadences} />);
    expect(screen.queryByRole("button", { name: "Inscrever" })).toBeNull();
    other.unmount();

    user = { email: "comercial@startrh.io", name: "Master", role: "master" };
    render(<EnrollmentPanel contact={contact()} cadences={cadences} />);
    expect(screen.getByRole("button", { name: "Inscrever" })).toBeTruthy();
  });

  it("shows the dnc refusal in pt-BR", async () => {
    callable.mockResolvedValueOnce({ data: { refused: "dnc" } });
    render(<EnrollmentPanel contact={contact()} cadences={cadences} />);
    fireEvent.change(screen.getByLabelText("Cadência"), { target: { value: "cad1" } });
    fireEvent.click(screen.getByRole("button", { name: "Inscrever" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Este contato está na lista de não contatar");
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "enrollContactCallable");
    expect(callable).toHaveBeenCalledWith({ contactId: "c1", cadenceId: "cad1" });
  });

  it("shows the no_channel_for_cadence refusal in pt-BR", async () => {
    callable.mockResolvedValueOnce({ data: { refused: "no_channel_for_cadence" } });
    render(<EnrollmentPanel contact={contact()} cadences={cadences} />);
    fireEvent.change(screen.getByLabelText("Cadência"), { target: { value: "cad1" } });
    fireEvent.click(screen.getByRole("button", { name: "Inscrever" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Este contato não tem e-mail nem LinkedIn para os passos dessa cadência",
    );
  });

  it("shows cadence, step 3 of 8 and status", async () => {
    enrollment = active();
    render(<EnrollmentPanel contact={contact({ activeEnrollmentId: "e1" })} cadences={cadences} />);
    expect(screen.getByText("Cadência RH")).toBeTruthy();
    expect(await screen.findByText("Passo 3 de 8")).toBeTruthy();
    expect(screen.getByText("Ativa")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pausar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Encerrar" })).toBeTruthy();
  });

  it("paused: shows the pause reason and Retomar calls resume", async () => {
    enrollment = active({ status: "paused", pauseReason: "conta_desconectada" });
    callable.mockResolvedValueOnce({ data: { ok: true } });
    render(<EnrollmentPanel contact={contact({ activeEnrollmentId: "e1" })} cadences={cadences} />);
    expect(screen.getByText("Conta do SDR desconectada")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retomar" }));
    await waitFor(() => expect(callable).toHaveBeenCalledWith({ enrollmentId: "e1" }));
    expect(httpsCallable).toHaveBeenCalledWith(expect.anything(), "resumeEnrollmentCallable");
  });

  it("hides the controls from a non-owner SDR", () => {
    enrollment = active();
    user = { email: "outro@startrh.io", name: "Outro", role: "sdr" };
    render(<EnrollmentPanel contact={contact({ activeEnrollmentId: "e1" })} cadences={cadences} />);
    expect(screen.queryByRole("button", { name: "Pausar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Encerrar" })).toBeNull();
  });

  it("an unknown refusal on resume names the action (retomar)", async () => {
    enrollment = active({ status: "paused", pauseReason: "manual" });
    callable.mockResolvedValueOnce({ data: { refused: "algo_novo" } });
    render(<EnrollmentPanel contact={contact({ activeEnrollmentId: "e1" })} cadences={cadences} />);
    fireEvent.click(screen.getByRole("button", { name: "Retomar" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Não foi possível retomar este contato.");
  });
});
