import { describe, expect, it, vi } from "vitest";
import { UnipileError, createUnipileClient } from "../../src/integrations/unipile";

const KEY = "secret-key-123";
const DSN = "api1.unipile.com:13111";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const asFetch = (f: unknown) => f as typeof fetch;
function setup(body: unknown, status = 200) {
  const fetchFn = vi.fn(async () => json(body, status));
  const client = createUnipileClient(DSN, KEY, asFetch(fetchFn));
  const last = () => {
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    return { url, init, headers: init.headers as Record<string, string> };
  };
  return { client, last, fetchFn };
}

describe("createHostedAuthLink", () => {
  const base = {
    providers: ["LINKEDIN", "GOOGLE"],
    name: "user-1",
    notifyUrl: "https://n.example/hook",
    successRedirectUrl: "https://app/ok",
    failureRedirectUrl: "https://app/fail",
    expiresOn: new Date("2026-12-07T12:00:00.000Z"),
  };
  it("posts create body as JSON", async () => {
    const { client, last } = setup({ object: "HostedAuthUrl", url: "https://account.unipile.com/x" });
    const r = await client.createHostedAuthLink({ type: "create", ...base });
    const { url, init, headers } = last();
    expect(r).toEqual({ url: "https://account.unipile.com/x" });
    expect(url).toBe(`https://${DSN}/api/v1/hosted/accounts/link`);
    expect(init.method).toBe("POST");
    expect(headers["X-API-KEY"]).toBe(KEY);
    expect(JSON.parse(init.body as string)).toEqual({
      type: "create",
      providers: ["LINKEDIN", "GOOGLE"],
      expiresOn: "2026-12-07T12:00:00.000Z",
      api_url: `https://${DSN}`,
      name: "user-1",
      notify_url: "https://n.example/hook",
      success_redirect_url: "https://app/ok",
      failure_redirect_url: "https://app/fail",
    });
  });
  it("reconnect sends reconnect_account and no providers", async () => {
    const { client, last } = setup({ url: "u" });
    await client.createHostedAuthLink({ type: "reconnect", ...base, reconnectAccount: "acc9" });
    const b = JSON.parse(last().init.body as string);
    expect(b.reconnect_account).toBe("acc9");
    expect(b.providers).toBeUndefined();
  });
});

describe("getAccount", () => {
  it("maps fields and picks the non-OK source status", async () => {
    const { client, last } = setup({
      id: "a1",
      type: "LINKEDIN",
      name: "Ana",
      sources: [{ id: "s", status: "CREDENTIALS" }],
      connection_params: { im: { id: "ACoXYZ", username: "ana" } },
    });
    const r = await client.getAccount("a1");
    expect(last().url).toBe(`https://${DSN}/api/v1/accounts/a1`);
    expect(last().init.method).toBe("GET");
    expect(r).toEqual({ id: "a1", type: "LINKEDIN", status: "CREDENTIALS", providerUserId: "ACoXYZ", name: "Ana" });
  });
  it("null providerUserId and OK status for mail", async () => {
    const { client } = setup({ id: "m", type: "GOOGLE_OAUTH", name: "x", sources: [{ id: "s", status: "OK" }] });
    expect(await client.getAccount("m")).toMatchObject({ status: "OK", providerUserId: null });
  });
});

describe("sendEmail", () => {
  const args = {
    accountId: "a1",
    to: { identifier: "lead@x.com", displayName: "Lead" },
    subject: "Oi",
    bodyHtml: "<p>Oi</p>",
    trackingLabel: "step-1",
    idempotencyKey: "idem-1",
  };
  it("sends multipart with tracking and idempotency header", async () => {
    const { client, last } = setup({ object: "EmailSent", tracking_id: "t1", provider_id: "p1" }, 201);
    const r = await client.sendEmail(args);
    const { url, init, headers } = last();
    expect(r).toEqual({ providerMessageId: "p1", trackingId: "t1" });
    expect(url).toBe(`https://${DSN}/api/v1/emails`);
    expect(init.method).toBe("POST");
    expect(headers["X-API-KEY"]).toBe(KEY);
    expect(headers["Idempotency-Key"]).toBe("idem-1");
    const f = init.body as FormData;
    expect(f).toBeInstanceOf(FormData);
    expect(f.get("account_id")).toBe("a1");
    expect(JSON.parse(f.get("to") as string)).toEqual([{ identifier: "lead@x.com", display_name: "Lead" }]);
    expect(f.get("subject")).toBe("Oi");
    expect(f.get("body")).toBe("<p>Oi</p>");
    expect(f.has("reply_to")).toBe(false);
    expect(JSON.parse(f.get("tracking_options") as string)).toEqual({ opens: true, links: true, label: "step-1" });
  });
  it("sends reply_to when given", async () => {
    const { client, last } = setup({ tracking_id: "t", provider_id: "p" }, 201);
    await client.sendEmail({ ...args, replyTo: "orig-id" });
    expect((last().init.body as FormData).get("reply_to")).toBe("orig-id");
  });
});

describe("LinkedIn methods", () => {
  it("getUserProfile", async () => {
    const { client, last } = setup({ provider_id: "ACo1", public_identifier: "ana", is_relationship: true });
    const r = await client.getUserProfile("a1", "ana-silva");
    expect(last().url).toBe(`https://${DSN}/api/v1/users/ana-silva?account_id=a1`);
    expect(last().init.method).toBe("GET");
    expect(r).toEqual({ providerId: "ACo1", publicIdentifier: "ana", isRelationship: true });
  });
  it("sendInvitation posts JSON without message", async () => {
    const { client, last } = setup({ object: "UserInvitationSent", invitation_id: "inv1" }, 201);
    const r = await client.sendInvitation("a1", "ACo1");
    expect(last().url).toBe(`https://${DSN}/api/v1/users/invite`);
    expect(JSON.parse(last().init.body as string)).toEqual({ provider_id: "ACo1", account_id: "a1" });
    expect(r).toEqual({ invitationId: "inv1" });
  });
  it("startChat posts multipart", async () => {
    const { client, last } = setup({ object: "ChatStarted", chat_id: "c1", message_id: "m1" }, 201);
    const r = await client.startChat("a1", "ACo1", "Oi!");
    const f = last().init.body as FormData;
    expect(last().url).toBe(`https://${DSN}/api/v1/chats`);
    expect(f.get("account_id")).toBe("a1");
    expect(f.get("attendees_ids")).toBe("ACo1");
    expect(f.get("text")).toBe("Oi!");
    expect(r).toEqual({ chatId: "c1" });
  });
  it("sendChatMessage posts to the chat", async () => {
    const { client, last } = setup({ object: "MessageSent", message_id: "m2" }, 201);
    const r = await client.sendChatMessage("c1", "Olá");
    expect(last().url).toBe(`https://${DSN}/api/v1/chats/c1/messages`);
    expect((last().init.body as FormData).get("text")).toBe("Olá");
    expect(r).toEqual({ messageId: "m2" });
  });
  it("listUserPosts maps social_id and date", async () => {
    const { client, last } = setup({
      object: "PostList",
      items: [{ id: "1", social_id: "urn:li:activity:1", text: "t", date: "2026-12-01T10:00:00.000Z" }],
    });
    const r = await client.listUserPosts("a1", "ACo1", 5);
    expect(last().url).toBe(`https://${DSN}/api/v1/users/ACo1/posts?account_id=a1&limit=5`);
    expect(r).toEqual([{ socialId: "urn:li:activity:1", date: "2026-12-01T10:00:00.000Z" }]);
  });
  it("commentPost posts multipart to the post", async () => {
    const { client, last } = setup({ object: "CommentSent", comment_id: "x" }, 201);
    await client.commentPost("a1", "urn:li:activity:1", "Boa!");
    const f = last().init.body as FormData;
    expect(last().url).toBe(`https://${DSN}/api/v1/posts/urn%3Ali%3Aactivity%3A1/comments`);
    expect(f.get("account_id")).toBe("a1");
    expect(f.get("text")).toBe("Boa!");
  });
});

describe("webhooks", () => {
  it("listWebhooks", async () => {
    const { client, last } = setup({ items: [{ id: "w1", name: "n", source: "email", request_url: "https://r" }] });
    const r = await client.listWebhooks();
    expect(last().url).toBe(`https://${DSN}/api/v1/webhooks`);
    expect(r).toEqual([{ id: "w1", name: "n", source: "email", requestUrl: "https://r" }]);
  });
  it("createWebhook sends events when given", async () => {
    const { client, last } = setup({ object: "Webhook", webhook_id: "w3" }, 201);
    await client.createWebhook({ name: "n", source: "email", requestUrl: "https://r", headers: [], events: ["mail_sent"] });
    expect(JSON.parse(last().init.body as string).events).toEqual(["mail_sent"]);
  });
  it("createWebhook sends request_url and headers", async () => {
    const { client, last } = setup({ object: "Webhook", webhook_id: "w2" }, 201);
    const r = await client.createWebhook({
      name: "n",
      source: "email",
      requestUrl: "https://r",
      headers: [{ key: "Unipile-Auth", value: "s" }],
    });
    expect(JSON.parse(last().init.body as string)).toEqual({
      name: "n",
      source: "email",
      request_url: "https://r",
      headers: [{ key: "Unipile-Auth", value: "s" }],
    });
    expect(r).toEqual({ id: "w2" });
  });
});

describe("errors", () => {
  it("429 reads retry_after", async () => {
    const { client } = setup({ retry_after: 60 }, 429);
    const e = await client.getAccount("a").catch((x) => x);
    expect(e).toBeInstanceOf(UnipileError);
    expect(e).toMatchObject({ status: 429, retryAfterSeconds: 60 });
  });
  it("422 cannot_resend_yet becomes code", async () => {
    const { client } = setup({ type: "errors/cannot_resend_yet", status: 422 }, 422);
    const e = await client.sendInvitation("a", "p").catch((x) => x);
    expect(e).toMatchObject({ status: 422, code: "cannot_resend_yet", retryAfterSeconds: null });
  });
  it("network error has no key in message", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`boom ${KEY}`);
    });
    const c = createUnipileClient(DSN, KEY, asFetch(fetchFn));
    const e = await c.getAccount("a").catch((x) => x);
    expect(e).toBeInstanceOf(UnipileError);
    expect(e.status).toBe(0);
    expect(e.message).not.toContain(KEY);
  });
  it("non-JSON 200 becomes UnipileError", async () => {
    const c = createUnipileClient(DSN, KEY, asFetch(vi.fn(async () => new Response("<html>", { status: 200 }))));
    await expect(c.getAccount("a")).rejects.toBeInstanceOf(UnipileError);
  });
  it("HTTP error message has no key", async () => {
    const { client } = setup({}, 500);
    const e = await client.getAccount("a").catch((x) => x);
    expect(e.message).not.toContain(KEY);
    expect(e.status).toBe(500);
  });
  it("timeout becomes UnipileError code timeout and passes a signal", async () => {
    const fetchFn = vi.fn(async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    });
    const c = createUnipileClient(DSN, KEY, asFetch(fetchFn), { timeoutMs: 5 });
    const e = await c.sendEmail({
      accountId: "a",
      to: { identifier: "x@y.com", displayName: "X" },
      subject: "s",
      bodyHtml: "b",
      trackingLabel: "l",
      idempotencyKey: "k",
    }).catch((x) => x);
    expect(e).toBeInstanceOf(UnipileError);
    expect(e).toMatchObject({ code: "timeout", status: 0 });
    expect(e.message).not.toContain(KEY);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
  it("2xx without the returned id is bad_response", async () => {
    const { client } = setup({ object: "UserInvitationSent" }, 201);
    const e = await client.sendInvitation("a", "p").catch((x) => x);
    expect(e).toBeInstanceOf(UnipileError);
    expect(e.code).toBe("bad_response");
  });
  it("timeout while reading the body is code timeout", async () => {
    const res = new Response("{}", { status: 200 });
    res.json = async () => {
      throw new DOMException("The operation timed out", "TimeoutError");
    };
    const c = createUnipileClient(DSN, KEY, asFetch(vi.fn(async () => res)));
    const e = await c.getAccount("a").catch((x) => x);
    expect(e).toBeInstanceOf(UnipileError);
    expect(e).toMatchObject({ code: "timeout", status: 0 });
  });
});
