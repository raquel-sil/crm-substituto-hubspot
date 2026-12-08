/** Unipile REST adapter (v1). Pure: no Firestore, injectable fetch, API key only in the X-API-KEY header. */

// Paths isolated here so unconfirmed ones are easy to fix (see task-4-report).
// UNCONFIRMED encodings/shapes (adjust here after the deploy smoke check):
// - sendEmail: `to` and `tracking_options` are sent as JSON-string multipart form fields.
// - startChat: `attendees_ids` is sent as a single form field (one attendee).
// - getAccount: providerUserId is read from connection_params.im.id (or im.user_id); mail accounts give null.
// - listWebhooks reads `items`; createWebhook reads `webhook_id` (fallback `id`).
// - 422 error code is read from body `type` ("errors/<code>"), falling back to `code`/`error`.
export const PATHS = {
  hostedLink: "/hosted/accounts/link",
  accounts: "/accounts",
  emails: "/emails",
  users: "/users",
  invite: "/users/invite",
  chats: "/chats",
  posts: "/posts",
  webhooks: "/webhooks",
} as const;

export class UnipileError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterSeconds: number | null = null,
    public readonly code: string | null = null,
  ) {
    super(message);
    this.name = "UnipileError";
  }
}

export interface UnipileWebhook {
  id: string;
  name: string | null;
  source: string | null;
  requestUrl: string | null;
}

function positiveNumber(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

function errorCode(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const raw = b.type ?? b.code ?? b.error;
  if (typeof raw !== "string" || !raw) return null;
  return raw.replace(/^errors\//, "");
}

export function createUnipileClient(
  dsn: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  options: { timeoutMs?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const host = dsn.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const base = `https://${host}/api/v1`;

  async function call(
    method: "GET" | "POST",
    path: string,
    opts: { query?: Record<string, string | number>; json?: unknown; form?: FormData; headers?: Record<string, string> } = {},
  ): Promise<Record<string, unknown>> {
    const qs = opts.query
      ? "?" + new URLSearchParams(Object.entries(opts.query).map(([k, v]) => [k, String(v)])).toString()
      : "";
    const headers: Record<string, string> = { "X-API-KEY": apiKey, accept: "application/json", ...opts.headers };
    let body: BodyInit | undefined;
    if (opts.form) body = opts.form; // fetch sets the multipart boundary itself
    else if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    let res: Response;
    try {
      res = await fetchFn(`${base}${path}${qs}`, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const n = (e as { name?: string } | null)?.name;
      if (n === "TimeoutError" || n === "AbortError") {
        throw new UnipileError(0, `Unipile request timed out calling ${method} ${path}`, null, "timeout");
      }
      throw new UnipileError(0, `Unipile network error calling ${method} ${path}`);
    }
    let parsed: unknown;
    let parseFailed = false;
    try {
      parsed = await res.json();
    } catch (e) {
      const n = (e as { name?: string } | null)?.name;
      if (n === "TimeoutError" || n === "AbortError") {
        throw new UnipileError(0, `Unipile request timed out reading ${method} ${path}`, null, "timeout");
      }
      parseFailed = true;
    }
    if (!res.ok) {
      const retryAfter =
        positiveNumber((parsed as Record<string, unknown> | undefined)?.retry_after) ??
        positiveNumber(res.headers.get("retry-after"));
      throw new UnipileError(
        res.status,
        `Unipile ${method} ${path} failed with HTTP ${res.status}`,
        res.status === 429 ? retryAfter : null,
        errorCode(parsed),
      );
    }
    if (parseFailed || !parsed || typeof parsed !== "object") {
      throw new UnipileError(res.status, `Unipile returned a non-JSON response from ${method} ${path}`);
    }
    return parsed as Record<string, unknown>;
  }

  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const need = (r: Record<string, unknown>, key: string, path: string): string => {
    const v = r[key];
    if (typeof v !== "string" || !v) {
      throw new UnipileError(200, `Unipile response from ${path} is missing ${key}`, null, "bad_response");
    }
    return v;
  };

  return {
    async createHostedAuthLink(p: {
      type: "create" | "reconnect";
      providers: string[];
      name: string;
      notifyUrl: string;
      successRedirectUrl: string;
      failureRedirectUrl: string;
      reconnectAccount?: string;
      expiresOn: Date;
    }): Promise<{ url: string }> {
      const json: Record<string, unknown> = {
        type: p.type,
        expiresOn: p.expiresOn.toISOString(),
        api_url: `https://${host}`,
        name: p.name,
        notify_url: p.notifyUrl,
        success_redirect_url: p.successRedirectUrl,
        failure_redirect_url: p.failureRedirectUrl,
      };
      if (p.type === "create") json.providers = p.providers;
      else if (p.reconnectAccount) json.reconnect_account = p.reconnectAccount;
      const r = await call("POST", PATHS.hostedLink, { json });
      return { url: str(r.url) };
    },

    async getAccount(accountId: string) {
      const r = await call("GET", `${PATHS.accounts}/${encodeURIComponent(accountId)}`);
      const sources = Array.isArray(r.sources) ? (r.sources as Array<{ status?: string }>) : [];
      const bad = sources.find((s) => s.status && s.status !== "OK");
      const status = bad?.status ?? sources[0]?.status ?? "UNKNOWN";
      const im = ((r.connection_params as Record<string, unknown> | undefined)?.im ?? {}) as Record<string, unknown>;
      const rawId = im.id ?? im.user_id;
      return {
        id: str(r.id),
        type: str(r.type),
        status,
        providerUserId: typeof rawId === "string" && rawId ? rawId : null,
        name: str(r.name),
      };
    },

    async sendEmail(p: {
      accountId: string;
      to: { identifier: string; displayName: string };
      subject: string;
      bodyHtml: string;
      replyTo?: string;
      trackingLabel: string;
      idempotencyKey: string;
    }): Promise<{ providerMessageId: string; trackingId: string }> {
      const form = new FormData();
      form.append("account_id", p.accountId);
      form.append("to", JSON.stringify([{ identifier: p.to.identifier, display_name: p.to.displayName }]));
      form.append("subject", p.subject);
      form.append("body", p.bodyHtml);
      if (p.replyTo) form.append("reply_to", p.replyTo);
      form.append("tracking_options", JSON.stringify({ opens: true, links: true, label: p.trackingLabel }));
      const r = await call("POST", PATHS.emails, { form, headers: { "Idempotency-Key": p.idempotencyKey } });
      return {
        providerMessageId: need(r, "provider_id", PATHS.emails),
        trackingId: need(r, "tracking_id", PATHS.emails),
      };
    },

    async getUserProfile(accountId: string, identifier: string) {
      const r = await call("GET", `${PATHS.users}/${encodeURIComponent(identifier)}`, {
        query: { account_id: accountId },
      });
      return {
        providerId: str(r.provider_id),
        publicIdentifier: str(r.public_identifier),
        isRelationship: r.is_relationship === true,
      };
    },

    async sendInvitation(accountId: string, providerId: string): Promise<{ invitationId: string }> {
      // No message: free LinkedIn accounts only allow ~5 invitations/month with a note.
      const r = await call("POST", PATHS.invite, { json: { provider_id: providerId, account_id: accountId } });
      return { invitationId: need(r, "invitation_id", PATHS.invite) };
    },

    async startChat(accountId: string, attendeeProviderId: string, text: string): Promise<{ chatId: string }> {
      const form = new FormData();
      form.append("account_id", accountId);
      form.append("attendees_ids", attendeeProviderId);
      form.append("text", text);
      const r = await call("POST", PATHS.chats, { form });
      return { chatId: need(r, "chat_id", PATHS.chats) };
    },

    async sendChatMessage(chatId: string, text: string): Promise<{ messageId: string }> {
      const form = new FormData();
      form.append("text", text);
      const r = await call("POST", `${PATHS.chats}/${encodeURIComponent(chatId)}/messages`, { form });
      return { messageId: need(r, "message_id", PATHS.chats) };
    },

    async listUserPosts(
      accountId: string,
      providerId: string,
      limit: number,
    ): Promise<Array<{ socialId: string; date: string }>> {
      const r = await call("GET", `${PATHS.users}/${encodeURIComponent(providerId)}/posts`, {
        query: { account_id: accountId, limit },
      });
      const items = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : [];
      return items.map((i) => ({ socialId: str(i.social_id), date: str(i.date) }));
    },

    async commentPost(accountId: string, socialId: string, text: string): Promise<void> {
      const form = new FormData();
      form.append("account_id", accountId);
      form.append("text", text);
      await call("POST", `${PATHS.posts}/${encodeURIComponent(socialId)}/comments`, { form });
    },

    async listWebhooks(): Promise<UnipileWebhook[]> {
      const r = await call("GET", PATHS.webhooks);
      const items = Array.isArray(r.items) ? (r.items as Array<Record<string, unknown>>) : [];
      return items.map((i) => ({
        id: str(i.id),
        name: typeof i.name === "string" ? i.name : null,
        source: typeof i.source === "string" ? i.source : null,
        requestUrl: typeof i.request_url === "string" ? i.request_url : null,
      }));
    },

    async createWebhook(p: {
      name: string;
      source: string;
      requestUrl: string;
      headers: Array<{ key: string; value: string }>;
      events?: string[];
    }): Promise<{ id: string }> {
      const json: Record<string, unknown> = {
        name: p.name,
        source: p.source,
        request_url: p.requestUrl,
        headers: p.headers,
      };
      if (p.events) json.events = p.events;
      const r = await call("POST", PATHS.webhooks, { json });
      return { id: str(r.webhook_id ?? r.id) };
    },
  };
}

export type UnipileClient = ReturnType<typeof createUnipileClient>;
