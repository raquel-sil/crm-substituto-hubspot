import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";

vi.mock("../../src/services/firestore", () => ({
  getSettings: async () => DEFAULT_SETTINGS,
}));

import { requireMaster, requireUser } from "../../src/auth/roles";

const req = (token?: Record<string, unknown>) =>
  ({ auth: token ? { uid: "u", token } : undefined }) as never;

const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);

describe("requireUser / requireMaster", () => {
  it("no auth -> unauthenticated", async () => {
    expect(await code(requireUser(req()))).toBe("unauthenticated");
  });
  it("gmail token -> permission-denied", async () => {
    expect(await code(requireUser(req({ email: "a@gmail.com", email_verified: true })))).toBe("permission-denied");
  });
  it("unverified token -> permission-denied", async () => {
    expect(await code(requireUser(req({ email: "ana@startrh.io", email_verified: false })))).toBe("permission-denied");
  });
  it("sdr passes requireUser, fails requireMaster", async () => {
    const t = { email: "Ana@startrh.io", email_verified: true };
    expect(await requireUser(req(t))).toEqual({ email: "ana@startrh.io", role: "sdr" });
    expect(await code(requireMaster(req(t)))).toBe("permission-denied");
  });
  it("master passes", async () => {
    const t = { email: "comercial@startrh.io", email_verified: true };
    expect((await requireMaster(req(t))).role).toBe("master");
  });
  it("stale master claim is ignored", async () => {
    const t = { email: "ana@startrh.io", email_verified: true, role: "master" };
    expect(await code(requireMaster(req(t)))).toBe("permission-denied");
  });
});
