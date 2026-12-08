import { beforeEach, describe, expect, it, vi } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { DEFAULT_SETTINGS, type Contact } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { processUnipileWebhook } from "../../src/http/unipileWebhook";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";
const SENT = new Date("2026-12-10T15:00:00Z");
const at = (sec: number) => new Date(SENT.getTime() + sec * 1000).toISOString();
const NOW = new Date(SENT.getTime() + 3600_000);
const SECRET = "s3cret";

const contact = (over: Partial<Contact> = {}): Contact =>
  ({
    companyDomain: "exemplo.com.br",
    firstName: "Alice",
    lastName: "X",
    email: "alice@exemplo.com.br",
    linkedinSlug: "alice-x",
    country: "Brazil",
    ownerEmail: "a@startrh.io",
    status: "novo",
    cadenceBlocked: null,
    linkedinProviderId: null,
    activeEnrollmentId: "e1",
    phone: null,
    phoneRequestedAt: null,
    ...over,
  }) as Contact;

function mk() {
  const classify = vi.fn(async () => ({ category: "real", returnDate: null }) as never);
  const onQualifiedEngagement = vi.fn(async () => {});
  const phone = { apollo: { requestPhone: vi.fn() }, token: "t" };
  return { classify, onQualifiedEngagement, deps: { classifier: { classify }, onQualifiedEngagement, phone } };
}
const call = (body: unknown, m = mk(), auth: unknown = SECRET) =>
  processUnipileWebhook({ auth, body }, SECRET, () => m.deps, NOW);
const count = async (col: string) => (await db.collection(col).get()).size;
const interactions = async () => (await db.collection("interactions").get()).docs.map((d) => d.data());

const opened = (over = {}) => ({
  event: "mail_opened",
  event_id: "ev1",
  tracking_id: "t1",
  label: "e1:0",
  account_id: "accE",
  date: at(600),
  ...over,
});
const clicked = (url: string, sec: number, id: string) => ({
  event: "mail_link_clicked",
  event_id: id,
  label: "e1:0",
  account_id: "accE",
  url,
  date: at(sec),
});

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({ ...DEFAULT_SETTINGS, masterEmails: ["master@startrh.io"] });
  await db.doc("contacts/c1").set(contact());
  await db.doc("enrollments/e1").set({
    contactId: "c1", companyDomain: "exemplo.com.br", ownerEmail: "a@startrh.io", cadenceId: "cad1",
    cadenceName: "Varejo", version: 1, stepIndex: 1, status: "active",
  });
  await db.doc("cadences/cad1/versions/1").set({
    steps: [{ channel: "email", subject: "x", body: "y", delayBusinessDays: 0 }],
  });
  await db.doc("sentMessages/e1_0").set({
    channel: "email", accountId: "accE", ownerEmail: "a@startrh.io", contactId: "c1", enrollmentId: "e1",
    stepIndex: 0, providerMessageId: "p1", trackingId: "t1", chatId: null, subject: "Oi", sentAt: Timestamp.fromDate(SENT),
  });
  await db.doc("unipileAccounts/accL").set({
    accountId: "accL", ownerEmail: "a@startrh.io", provider: "LINKEDIN", status: "ok", providerUserId: "ME1", displayName: "SDR",
  });
  await db.doc("unipileAccounts/accE").set({
    accountId: "accE", ownerEmail: "a@startrh.io", provider: "GOOGLE", status: "ok", providerUserId: "sdr@startrh.io", displayName: "SDR",
  });
});

describe("unipileWebhook", () => {
  it("rejects a missing or wrong Unipile-Auth header with 401 and does nothing", async () => {
    expect((await call(opened(), mk(), null)).status).toBe(401);
    expect((await call(opened(), mk(), "wrong")).status).toBe(401);
    expect(await count("interactions")).toBe(0);
    expect(await count("webhookEvents")).toBe(0);
  });

  it("duplicate webhook delivery is processed once", async () => {
    expect((await call(opened())).status).toBe(200);
    expect((await call(opened())).status).toBe(200);
    expect(await count("interactions")).toBe(1);
  });

  it("dedupes events without event_id by a hash of the identifying fields", async () => {
    const b = opened({ event_id: undefined });
    await call(b);
    await call(b);
    expect(await count("interactions")).toBe(1);
  });

  it("open becomes a weak email_opened interaction with the exact text", async () => {
    await call(opened());
    const [i] = await interactions();
    expect(i).toMatchObject({
      kind: "email_opened", weak: true, contactId: "c1", ownerEmail: "a@startrh.io", enrollmentId: "e1", channel: "email",
      description: "Abriu o e-mail 1 da cadência Varejo",
    });
  });

  it("falls back to tracking_id when the label is missing", async () => {
    await call(opened({ label: undefined }));
    expect(await count("interactions")).toBe(1);
  });

  it("ignores tracking events of unknown e-mails", async () => {
    expect((await call(opened({ label: "zzz:3", tracking_id: "nope" }))).status).toBe(200);
    expect(await count("interactions")).toBe(0);
  });

  it("click 10 s after the send is suspectedBot and asks for no phone", async () => {
    const m = mk();
    await call(clicked("https://exemplo.com/agenda.html", 10, "c1"), m);
    const [i] = await interactions();
    expect(i).toMatchObject({
      kind: "link_clicked", suspectedBot: true,
      description: "Possível clique automático no link agenda do e-mail 1",
    });
    expect(m.onQualifiedEngagement).not.toHaveBeenCalled();
  });

  it("click 5 minutes after the send asks for the phone once", async () => {
    const m = mk();
    await call(clicked("https://exemplo.com/a/proposta.pdf", 300, "c2"), m);
    await call(clicked("https://exemplo.com/a/proposta.pdf", 300, "c2"), m); // redelivery
    const [i] = await interactions();
    expect(i).toMatchObject({ kind: "link_clicked", suspectedBot: false, description: "Clicou no link proposta do e-mail 1" });
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
    expect(m.onQualifiedEngagement).toHaveBeenCalledWith("c1", "link_click", NOW, m.deps.phone);
    expect((await db.collection("sentMessages/e1_0/clicks").get()).size).toBe(1);
  });

  it("uses the domain as the link label when the url has no path", async () => {
    await call(clicked("https://startrh.io/", 300, "c3"));
    expect((await interactions())[0].description).toBe("Clicou no link startrh.io do e-mail 1");
  });

  it("two different links within 2 s: the second is suspectedBot", async () => {
    const m = mk();
    await call(clicked("https://exemplo.com/um", 300, "c4"), m);
    await call(clicked("https://exemplo.com/dois", 302, "c5"), m);
    const list = await interactions();
    expect(list.filter((i) => i.suspectedBot)).toHaveLength(1);
    expect(list.find((i) => i.suspectedBot)!.description).toContain("dois");
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
  });

  it("new_relation records invite_accepted on the owner's contact (by slug) and asks for the phone", async () => {
    await db.doc("contacts/other").set(contact({ ownerEmail: "b@startrh.io" })); // same slug, other owner
    const m = mk();
    await call({ event: "new_relation", event_id: "r1", account_id: "accL", user_provider_id: "ACoAA9", user_public_identifier: "alice-x" }, m);
    const [i] = await interactions();
    expect(i).toMatchObject({
      kind: "invite_accepted", contactId: "c1", ownerEmail: "a@startrh.io", enrollmentId: "e1", channel: "linkedin",
      description: "Aceitou o convite de conexão no LinkedIn",
    });
    expect(m.onQualifiedEngagement).toHaveBeenCalledWith("c1", "invite_accepted", NOW, m.deps.phone);
    expect((await db.doc("contacts/c1").get()).data()?.linkedinProviderId).toBe("ACoAA9");
  });

  it("new_relation matches by linkedinProviderId first", async () => {
    await db.doc("contacts/c1").update({ linkedinProviderId: "ACoAA9", linkedinSlug: "other-slug" });
    await call({ event: "new_relation", event_id: "r2", account_id: "accL", user_provider_id: "ACoAA9", user_public_identifier: "zzz" });
    expect((await interactions())[0]).toMatchObject({ kind: "invite_accepted", contactId: "c1" });
  });

  it("new_relation from an unknown person or account does nothing", async () => {
    await call({ event: "new_relation", event_id: "r3", account_id: "accL", user_provider_id: "x", user_public_identifier: "nobody" });
    await call({ event: "new_relation", event_id: "r4", account_id: "ghost", user_provider_id: "ACoAA9", user_public_identifier: "alice-x" });
    expect(await count("interactions")).toBe(0);
  });

  it("mail_received is mapped into handleInbound (real reply alerts the owner)", async () => {
    const m = mk();
    await call(
      {
        event: "mail_received", event_id: "m1", email_id: "em1", account_id: "accE", subject: "Re: Oi",
        body_plain: "Vamos conversar", from_attendee: { identifier: "Alice@Exemplo.com.br" }, in_reply_to: { message_id: "<x>" },
      },
      m,
    );
    expect(m.classify).toHaveBeenCalledWith(expect.objectContaining({ text: "Vamos conversar", subject: "Re: Oi", now: expect.any(Date) }));
    expect(await count("replyAlerts")).toBe(1);
  });

  it("own e-mail echo (sender is the account) is not a reply", async () => {
    const m = mk();
    await call(
      { event: "mail_received", event_id: "m2", email_id: "em2", account_id: "accE", body_plain: "oi", from_attendee: { identifier: "SDR@startrh.io" } },
      m,
    );
    expect(m.classify).not.toHaveBeenCalled();
  });

  it("message_received is mapped into handleInbound; own echo is ignored", async () => {
    const m = mk();
    const base = { event: "message_received", account_id: "accL", account_info: { user_id: "ME1" }, chat_id: "ch1", message: "Topo" };
    await call({ ...base, event_id: "l1", message_id: "mm1", sender: { attendee_provider_id: "ACoAA1" } }, m);
    expect(m.classify).not.toHaveBeenCalled(); // contact has no linkedinProviderId yet
    await db.doc("contacts/c1").update({ linkedinProviderId: "ACoAA1" });
    await call({ ...base, event_id: "l2", message_id: "mm2", sender: { attendee_provider_id: "ACoAA1" } }, m);
    await call({ ...base, event_id: "l3", message_id: "mm3", sender: { attendee_provider_id: "ME1" } }, m);
    expect(m.classify).toHaveBeenCalledTimes(1);
    expect((await db.collection("replyAlerts").get()).docs[0].data()).toMatchObject({ chatId: "ch1", channel: "linkedin" });
  });

  it("mail_sent is ignored", async () => {
    expect((await call({ event: "mail_sent", event_id: "s1", account_id: "accE" })).status).toBe(200);
    expect(await count("interactions")).toBe(0);
  });

  it("account status payload calls handleAccountStatus", async () => {
    const r = await call({ AccountStatus: { account_id: "accE", account_type: "GOOGLE", message: "CREDENTIALS" } });
    expect(r.status).toBe(200);
    expect((await db.doc("unipileAccounts/accE").get()).data()?.status).toBe("disconnected");
  });

  it("flat account status payload (event field) is accepted too", async () => {
    await call({ event: "credentials", account_id: "accE" });
    expect((await db.doc("unipileAccounts/accE").get()).data()?.status).toBe("disconnected");
  });

  it("a failure keeps the marker unfinished so the redelivery runs again, then marks it done", async () => {
    const m = mk();
    m.classify.mockRejectedValueOnce(new Error("boom"));
    const body = { event: "mail_received", event_id: "m9", email_id: "em9", account_id: "accE", body_plain: "x", from_attendee: { identifier: "alice@exemplo.com.br" } };
    await expect(call(body, m)).rejects.toThrow("boom");
    expect((await db.collection("webhookEvents").get()).docs.map((d) => d.data().status)).toEqual(["processing"]);
    await call(body, m);
    expect(await count("replyAlerts")).toBe(1);
    expect((await db.collection("webhookEvents").get()).docs.map((d) => d.data().status)).toEqual(["done"]);
  });

  it("account status events of different accounts are all applied (no dedupe marker)", async () => {
    await db.doc("unipileAccounts/accE2").set({
      accountId: "accE2", ownerEmail: "b@startrh.io", provider: "GOOGLE", status: "ok", providerUserId: "b@startrh.io", displayName: "B",
    });
    await call({ AccountStatus: { account_id: "accE", account_type: "GOOGLE", message: "CREDENTIALS" } });
    await call({ AccountStatus: { account_id: "accE2", account_type: "GOOGLE", message: "CREDENTIALS" } });
    expect((await db.doc("unipileAccounts/accE").get()).data()?.status).toBe("disconnected");
    expect((await db.doc("unipileAccounts/accE2").get()).data()?.status).toBe("disconnected");
    expect(await count("webhookEvents")).toBe(0);
  });

  it("CREDENTIALS, OK, CREDENTIALS for the same account applies all three", async () => {
    const st = (message: string) => ({ AccountStatus: { account_id: "accE", account_type: "GOOGLE", message } });
    const status = async () => (await db.doc("unipileAccounts/accE").get()).data()?.status;
    await call(st("CREDENTIALS"));
    expect(await status()).toBe("disconnected");
    await call(st("OK"));
    expect(await status()).toBe("ok");
    await call(st("CREDENTIALS"));
    expect(await status()).toBe("disconnected");
  });

  it("parallel deliveries of the same event are processed once", async () => {
    const m = mk();
    await Promise.all([call(opened(), m), call(opened(), m), call(clicked("https://exemplo.com/x", 300, "p1"), m), call(clicked("https://exemplo.com/x", 300, "p1"), m)]);
    const list = await interactions();
    expect(list.filter((i) => i.kind === "email_opened")).toHaveLength(1);
    expect(list.filter((i) => i.kind === "link_clicked")).toHaveLength(1);
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(1);
    expect((await db.collection("sentMessages/e1_0/clicks").get()).size).toBe(1);
  });

  it("parallel clicks on different links 1 s apart: at least one is suspectedBot, one phone request at most", async () => {
    const m = mk();
    await Promise.all([
      call(clicked("https://exemplo.com/um", 300, "q1"), m),
      call(clicked("https://exemplo.com/dois", 301, "q2"), m),
    ]);
    const list = (await interactions()).filter((i) => i.kind === "link_clicked");
    expect(list).toHaveLength(2);
    expect(list.some((i) => i.suspectedBot)).toBe(true);
    expect(m.onQualifiedEngagement.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("a failed phone request after a click is retried on redelivery without a second interaction", async () => {
    const m = mk();
    m.onQualifiedEngagement.mockRejectedValueOnce(new Error("apollo down"));
    const b = clicked("https://exemplo.com/proposta", 300, "f1");
    await expect(call(b, m)).rejects.toThrow("apollo down");
    await call(b, m);
    expect(await count("interactions")).toBe(1);
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(2);
    expect((await db.collection("sentMessages/e1_0/clicks").get()).size).toBe(1);
    await call(b, m); // done now: nothing more
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(2);
  });

  it("a failed phone request after invite_accepted is retried without a second interaction", async () => {
    const m = mk();
    m.onQualifiedEngagement.mockRejectedValueOnce(new Error("apollo down"));
    const b = { event: "new_relation", event_id: "r9", account_id: "accL", user_provider_id: "ACoAA9", user_public_identifier: "alice-x" };
    await expect(call(b, m)).rejects.toThrow("apollo down");
    await call(b, m);
    expect(await count("interactions")).toBe(1);
    expect(m.onQualifiedEngagement).toHaveBeenCalledTimes(2);
  });
});
