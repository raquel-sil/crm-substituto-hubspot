import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { email: "comercial@startrh.io", name: "Master", role: "master" } }),
}));

let settingsFails = false;
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, name: string) => ({ kind: "collection", name }),
  doc: () => ({ kind: "doc" }),
  orderBy: () => ({}),
  query: (c: { name: string }) => ({ kind: "query", name: c.name }),
  onSnapshot: (ref: { kind: string; name?: string }, ok: (s: unknown) => void, err?: (e: unknown) => void) => {
    if (ref.kind === "doc") {
      if (settingsFails) err?.({ code: "permission-denied" });
      else ok({ exists: () => false, data: () => ({}) });
    } else if (ref.name === "users") {
      ok({
        docs: [
          {
            id: "a@startrh.io",
            data: () => ({ name: "Ana", active: true, inRotation: true, rotationWeight: 1, maxActiveLeads: 10, activeLeadCount: 0 }),
          },
        ],
      });
    } else {
      const acc = (accountId: string, provider: string, status: string) => ({
        data: () => ({ accountId, ownerEmail: "a@startrh.io", provider, status }),
      });
      ok({ docs: [acc("1", "LINKEDIN", "ok"), acc("2", "GOOGLE", "disconnected"), acc("3", "OUTLOOK", "connecting")] });
    }
    return () => {};
  },
}));
vi.mock("firebase/functions", () => ({ httpsCallable: () => async () => ({ data: {} }) }));

import EquipePage from "./page";

describe("Equipe", () => {
  beforeEach(() => {
    settingsFails = false;
  });

  it("counts only connected (non-disconnected) accounts against the cap", async () => {
    render(<EquipePage />);
    expect(await screen.findByText("Contas Unipile em uso: 2 de 10")).toBeTruthy();
    expect(screen.getByText("Conectada")).toBeTruthy();
    expect(screen.getByText("Conectando...")).toBeTruthy();
  });

  it("shows the settings read error instead of swallowing it", async () => {
    settingsFails = true;
    render(<EquipePage />);
    expect((await screen.findByRole("alert")).textContent).toBe("Você não tem permissão para esta ação.");
  });
});
