import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import {
  accountForOwner,
  createConnectLinkImpl,
  handleAccountStatus,
  processAccountNotify,
  registerUnipileWebhooksImpl,
} from "../../src/services/accounts";
import { setStepEnqueue } from "../../src/jobs/stepQueue";
import type { UnipileClient } from "../../src/integrations/unipile";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const NOW = new Date("2026-12-10T15:00:00Z");
const SECRET = "s3cret";
const code = async (p: Promise<unknown>) => p.then(() => "ok", (e) => e.code);
const data = async (path: string) => (await db.doc(path).get()).data()!;

type Fake = {
  accounts: Record<string, { type: string; providerUserId: string | null }>;
  hooks: Array<{ id: string; name: string | null; source: string | null; requestUrl: string | null }>;
  created: Array<Record<string, unknown>>;
  links: Array<Record<string, unknown>>;
};
function fake(): { client: UnipileClient; f: Fake } {
  const f: Fake = { accounts: {}, hooks: [], created: [], links: [] };
  const client = {
    getAccount: async (id: string) => ({
      id,
      type: f.accounts[id].type,
      status: "OK",
      providerUserId: f.accounts[id].providerUserId,
      name: "x",
    }),
    listWebhooks: async () => f.hooks,
    createWebhook: async (p: { name: string; source: string; requestUrl: string }) => {
      f.created.push(p);
      f.hooks.push({ id: `w${f.hooks.length}`, name: p.name, source: p.source, requestUrl: p.requestUrl });
      return { id: "w" };
    },
    createHostedAuthLink: async (p: Record<string, unknown>) => {
      f.links.push(p);
      return { url: "https://account.unipile.com/x" };
    },
  } as unknown as UnipileClient;
  return { client, f };
}

const user = (email: string) =>
  db.doc(`users/${email}`).set({ email, channelsConnected: false, active: true });
const notify = (client: UnipileClient, body: unknown, token: string | null = SECRET) =>
  processAccountNotify({ token: token ?? undefined, body }, SECRET, client, NOW);

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  setStepEnqueue(vi.fn(async () => {}));
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await user("a@startrh.io");
  await user("master@startrh.io");
});

describe("unipileAccountNotify", () => {
  it("creates the account for the right SDR and sets channelsConnected with LinkedIn + email", async () => {
    const { client, f } = fake();
    f.accounts.li1 = { type: "LINKEDIN", providerUserId: "ACoXYZ" };
    f.accounts.em1 = { type: "GOOGLE_OAUTH", providerUserId: null };
    expect(await notify(client, { status: "CREATION_SUCCESS", account_id: "li1", name: "a@startrh.io" })).toEqual({ status: 200 });
    expect((await data("users/a@startrh.io")).channelsConnected).toBe(false);
    await notify(client, { status: "CREATION_SUCCESS", account_id: "em1", name: "A@startrh.io" });
    expect(await data("unipileAccounts/li1")).toMatchObject({
      accountId: "li1", ownerEmail: "a@startrh.io", provider: "LINKEDIN", status: "ok", providerUserId: "ACoXYZ",
    });
    expect(await data("unipileAccounts/em1")).toMatchObject({ ownerEmail: "a@startrh.io", provider: "GOOGLE", status: "ok" });
    expect((await data("users/a@startrh.io")).channelsConnected).toBe(true);
    expect((await accountForOwner("a@startrh.io", "linkedin"))?.accountId).toBe("li1");
    expect((await accountForOwner("a@startrh.io", "email"))?.accountId).toBe("em1");
    expect(await accountForOwner("master@startrh.io", "email")).toBeNull();
  });

  it("ignores an unknown name and rejects a missing or wrong token with 403", async () => {
    const { client, f } = fake();
    f.accounts.li1 = { type: "LINKEDIN", providerUserId: null };
    expect(await notify(client, { status: "CREATION_SUCCESS", account_id: "li1", name: "ghost@startrh.io" })).toEqual({ status: 200 });
    expect((await db.doc("unipileAccounts/li1").get()).exists).toBe(false);
    expect(await notify(client, { status: "CREATION_SUCCESS", account_id: "li1", name: "a@startrh.io" }, null)).toEqual({ status: 403 });
    expect(await notify(client, { status: "CREATION_SUCCESS", account_id: "li1", name: "a@startrh.io" }, "wrong-longer-token")).toEqual({ status: 403 });
    expect((await db.doc("unipileAccounts/li1").get()).exists).toBe(false);
  });
});

describe("handleAccountStatus", () => {
  async function connected() {
    const { client, f } = fake();
    f.accounts.li1 = { type: "LINKEDIN", providerUserId: "ACo1" };
    f.accounts.em1 = { type: "GOOGLE", providerUserId: null };
    await notify(client, { status: "CREATION_SUCCESS", account_id: "li1", name: "a@startrh.io" });
    await notify(client, { status: "CREATION_SUCCESS", account_id: "em1", name: "a@startrh.io" });
  }

  it("CREDENTIALS marks disconnected, notifies owner and master, channelsConnected false", async () => {
    await connected();
    await handleAccountStatus("li1", "CREDENTIALS", NOW);
    expect((await data("unipileAccounts/li1")).status).toBe("disconnected");
    expect((await data("users/a@startrh.io")).channelsConnected).toBe(false);
    const n = (await db.collection("notifications").get()).docs.map((d) => d.data());
    expect(n.map((x) => x.to).sort()).toEqual(["a@startrh.io", "master@startrh.io"]);
    expect(n.every((x) => x.kind === "account_disconnected" && x.read === false)).toBe(true);
    expect(n.find((x) => x.to === "a@startrh.io")!.message).toBe(
      "Sua conta do LinkedIn desconectou; reconecte em Minhas contas",
    );
    // repeated event does not notify again
    await handleAccountStatus("li1", "ERROR", NOW);
    expect((await db.collection("notifications").get()).size).toBe(2);
  });

  it("a failure after the status write is recovered by a retry without duplicate notifications", async () => {
    await connected();
    const boom = async () => {
      throw new Error("boom");
    };
    await expect(handleAccountStatus("li1", "CREDENTIALS", NOW, { afterStatusWrite: boom })).rejects.toThrow("boom");
    expect((await db.collection("notifications").get()).size).toBe(0);
    await handleAccountStatus("li1", "CREDENTIALS", new Date(NOW.getTime() + 1000));
    await handleAccountStatus("li1", "CREDENTIALS", new Date(NOW.getTime() + 2000));
    expect((await db.collection("notifications").get()).size).toBe(2);
  });

  it("two concurrent CREDENTIALS events notify each recipient once", async () => {
    await connected();
    await Promise.all([handleAccountStatus("li1", "CREDENTIALS", NOW), handleAccountStatus("li1", "CREDENTIALS", NOW)]);
    const n = (await db.collection("notifications").get()).docs.map((d) => d.data().to).sort();
    expect(n).toEqual(["a@startrh.io", "master@startrh.io"]);
  });

  it("maps statuses and ignores unknown accounts or statuses", async () => {
    await connected();
    await handleAccountStatus("li1", "CONNECTING", NOW);
    expect((await data("unipileAccounts/li1")).status).toBe("connecting");
    await handleAccountStatus("li1", "SOMETHING_NEW", NOW);
    expect((await data("unipileAccounts/li1")).status).toBe("connecting");
    for (const s of ["STOPPED", "DELETED"]) {
      await handleAccountStatus("li1", s, NOW);
      expect((await data("unipileAccounts/li1")).status).toBe("disconnected");
    }
    for (const s of ["OK", "RECONNECTED", "CREATION_SUCCESS", "SYNC_SUCCESS"]) {
      await handleAccountStatus("li1", "ERROR", NOW);
      await handleAccountStatus("li1", s, NOW);
      expect((await data("unipileAccounts/li1")).status).toBe("ok");
    }
    await handleAccountStatus("nope", "OK", NOW);
    expect((await db.doc("unipileAccounts/nope").get()).exists).toBe(false);
  });

  it("returning to ok resumes the owner's enrollments paused for conta_desconectada", async () => {
    await connected();
    const mk = (id: string, o: Record<string, unknown>) =>
      db.doc(`enrollments/${id}`).set({
        contactId: `c-${id}`, companyDomain: "acme.com", cadenceId: "cad", cadenceName: "Cad", cadenceVersion: 1,
        stepIndex: 0, status: "paused", pauseReason: "conta_desconectada", ownerEmail: "a@startrh.io",
        nextRunAt: null, resumeAt: null, updatedAt: Timestamp.fromDate(NOW), ...o,
      });
    await mk("e1", {});
    await mk("e2", { pauseReason: "manual" });
    await mk("e3", { ownerEmail: "b@startrh.io" });
    await handleAccountStatus("li1", "CREDENTIALS", NOW);
    await handleAccountStatus("li1", "RECONNECTED", NOW);
    expect(await data("enrollments/e1")).toMatchObject({ status: "active", pauseReason: null });
    expect(await data("enrollments/e2")).toMatchObject({ status: "paused", pauseReason: "manual" });
    expect(await data("enrollments/e3")).toMatchObject({ status: "paused" });
    expect((await data("users/a@startrh.io")).channelsConnected).toBe(true);
  });
});

describe("registerUnipileWebhooks", () => {
  it("creates the 5 webhooks once, even when called twice", async () => {
    const { client, f } = fake();
    const a = await registerUnipileWebhooksImpl(client, SECRET, "https://fn/unipileWebhook");
    const b = await registerUnipileWebhooksImpl(client, SECRET, "https://fn/unipileWebhook");
    expect(a.created.sort()).toEqual(["crm-account-status", "crm-email", "crm-email-tracking", "crm-messaging", "crm-users"]);
    expect(b.created).toEqual([]);
    expect(f.created).toHaveLength(5);
    const by = Object.fromEntries(f.created.map((c) => [c.name as string, c]));
    expect(by["crm-email"]).toMatchObject({ source: "email", events: ["mail_received", "mail_sent"], requestUrl: "https://fn/unipileWebhook" });
    expect(by["crm-email-tracking"]).toMatchObject({ source: "email_tracking", events: ["mail_opened", "mail_link_clicked"] });
    expect(by["crm-users"]).toMatchObject({ source: "users", events: ["new_relation"] });
    expect(by["crm-messaging"]).toMatchObject({ source: "messaging", events: ["message_received"] });
    expect(by["crm-account-status"].source).toBe("account_status");
    expect(by["crm-email"].headers).toEqual([
      { key: "Content-Type", value: "application/json" },
      { key: "Unipile-Auth", value: SECRET },
    ]);
  });
});

describe("createConnectLink", () => {
  const actor = { email: "a@startrh.io", role: "sdr" as const };
  it("builds a 1h link named after the SDR, email uses GOOGLE", async () => {
    const { client, f } = fake();
    const r = await createConnectLinkImpl(actor, { provider: "EMAIL", returnUrl: "https://crm.example.com/x?y=1" }, client, SECRET, NOW);
    expect(r).toEqual({ url: "https://account.unipile.com/x" });
    expect(f.links[0]).toMatchObject({
      type: "create", providers: ["GOOGLE"], name: "a@startrh.io",
      successRedirectUrl: "https://crm.example.com/contas?conectado=1",
      failureRedirectUrl: "https://crm.example.com/contas?erro=1",
    });
    expect((f.links[0].expiresOn as Date).getTime()).toBe(NOW.getTime() + 3600_000);
    expect(String(f.links[0].notifyUrl)).toContain("/unipileAccountNotify?token=" + SECRET);
    process.env.FUNCTIONS_EMULATOR = "true";
    await createConnectLinkImpl(actor, { provider: "LINKEDIN", returnUrl: "http://localhost:3000" }, client, SECRET, NOW);
    delete process.env.FUNCTIONS_EMULATOR;
    expect(f.links[1].providers).toEqual(["LINKEDIN"]);
  });
  it("rejects bad provider, bad returnUrl and reconnecting another SDR's account", async () => {
    const { client } = fake();
    const go = (i: object) => code(createConnectLinkImpl(actor, i, client, SECRET, NOW));
    expect(await go({ provider: "X", returnUrl: "https://a.com" })).toBe("invalid-argument");
    expect(await go({ provider: "EMAIL", returnUrl: "http://evil.com" })).toBe("invalid-argument");
    expect(await go({ provider: "EMAIL", returnUrl: "javascript:alert(1)" })).toBe("invalid-argument");
    await db.doc("unipileAccounts/x1").set({ accountId: "x1", ownerEmail: "b@startrh.io", provider: "LINKEDIN", status: "disconnected" });
    expect(await go({ provider: "LINKEDIN", reconnectAccountId: "x1", returnUrl: "https://a.com" })).toBe("permission-denied");
  });
  it("pins returnUrl to WEB_ORIGIN and accepts localhost only in the emulator", async () => {
    const { client } = fake();
    const go = (url: string) => code(createConnectLinkImpl(actor, { provider: "EMAIL", returnUrl: url }, client, SECRET, NOW));
    process.env.WEB_ORIGIN = "https://crm.startrh.io";
    try {
      expect(await go("https://evil.example.com")).toBe("invalid-argument");
      expect(await go("https://crm.startrh.io/x")).toBe("ok");
      process.env.FUNCTIONS_EMULATOR = "true";
      expect(await go("http://localhost:3000")).toBe("ok");
      delete process.env.FUNCTIONS_EMULATOR;
      expect(await go("http://localhost:3000")).toBe("invalid-argument");
    } finally {
      delete process.env.WEB_ORIGIN;
      delete process.env.FUNCTIONS_EMULATOR;
    }
  });
  it("reconnect uses type reconnect for own account", async () => {
    const { client, f } = fake();
    await db.doc("unipileAccounts/x2").set({ accountId: "x2", ownerEmail: "a@startrh.io", provider: "LINKEDIN", status: "disconnected" });
    await createConnectLinkImpl(actor, { provider: "LINKEDIN", reconnectAccountId: "x2", returnUrl: "https://a.com" }, client, SECRET, NOW);
    expect(f.links[0]).toMatchObject({ type: "reconnect", reconnectAccount: "x2", name: "a@startrh.io" });
  });
});
