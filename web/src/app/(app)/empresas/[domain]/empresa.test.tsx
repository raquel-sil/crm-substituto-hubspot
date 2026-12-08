import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/firebase", () => ({ getDb: () => ({}), getFirebaseFunctions: () => ({}) }));
vi.mock("next/navigation", () => ({ useParams: () => ({ domain: "acme.com" }) }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { email: "sdr@startrh.io", name: "Sdr", role: "sdr" } }),
}));

let failing = new Set<string>();
const contact = {
  firstName: "Maria",
  lastName: "Souza",
  title: "Gerente de RH",
  email: "maria@acme.com",
  phone: "+5511999990000",
  linkedinSlug: null,
  status: "novo",
  cadenceBlocked: null,
  ownerEmail: "sdr@startrh.io",
  activeEnrollmentId: null,
};
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, ...path: string[]) => ({ name: path[0], path }),
  doc: (_db: unknown, ...path: string[]) => ({ path: path.join("/") }),
  where: () => ({}),
  orderBy: () => ({}),
  limit: () => ({}),
  query: (c: { name: string; path: string[] }) => c,
  onSnapshot: () => () => {},
  getDoc: async () => ({ exists: () => true, data: () => ({ name: "Acme", source: "apollo", openDealCount: 0 }) }),
  getDocs: async (q: { name: string; path: string[] }) => {
    const key = q.path.length > 2 ? "history" : q.name;
    if (failing.has(key)) throw { code: "failed-precondition", message: "The query requires an index" };
    const docs: Array<{ id: string; data: () => unknown }> =
      key === "contacts" ? [{ id: "c1", data: () => contact }] : [];
    return { docs };
  },
}));

import EmpresaDetailPage from "./page";

describe("Empresa", () => {
  beforeEach(() => {
    failing = new Set();
  });

  it("a failing interactions query keeps contacts and shows the error only in Interações", async () => {
    failing = new Set(["interactions"]);
    render(<EmpresaDetailPage />);
    expect(await screen.findByText("Maria Souza")).toBeTruthy();
    expect(screen.queryByText("Nenhum contato.")).toBeNull();
    expect(screen.getByText("+5511999990000")).toBeTruthy();
    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toBe("Não foi possível carregar as interações.");
    expect(alerts[0].closest("section")?.textContent).toContain("Interações");
  });

  it("a failing cadences query keeps contacts and degrades only the picker", async () => {
    failing = new Set(["cadences"]);
    render(<EmpresaDetailPage />);
    expect(await screen.findByText("Maria Souza")).toBeTruthy();
    expect(await screen.findByText("Não foi possível carregar as cadências.")).toBeTruthy();
  });
});
