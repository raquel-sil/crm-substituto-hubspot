import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import type { Role, UnipileAccount } from "@crm/shared";
import { requireMaster, requireUser } from "../auth/roles";
import { REGION, UNIPILE_API_KEY, UNIPILE_DSN, UNIPILE_WEBHOOK_SECRET } from "../config";
import { functionUrl, secretsMatch } from "../http/urls";
import { createUnipileClient, type UnipileClient } from "../integrations/unipile";
import { db, getSettings } from "./firestore";
import { resumeEnrollment } from "./enrollment";

type Actor = { email: string; role: Role };
type AccountStatus = UnipileAccount["status"];
type Provider = UnipileAccount["provider"];

const bad = (msg: string) => new HttpsError("invalid-argument", msg);
const LINK_TTL_MS = 60 * 60 * 1000;

const STATUS_MAP: Record<string, AccountStatus> = {
  CREDENTIALS: "disconnected",
  ERROR: "disconnected",
  STOPPED: "disconnected",
  DELETED: "disconnected",
  OK: "ok",
  RECONNECTED: "ok",
  CREATION_SUCCESS: "ok",
  SYNC_SUCCESS: "ok",
  CONNECTING: "connecting",
};

/** Maps a Unipile account type to our provider; null for types we do not use (e.g. WhatsApp). */
function providerOf(type: string): Provider | null {
  const t = type.toUpperCase();
  if (t === "LINKEDIN") return "LINKEDIN";
  if (t.includes("GOOGLE")) return "GOOGLE";
  if (t.includes("OUTLOOK")) return "OUTLOOK";
  if (t === "MAIL" || t === "IMAP" || t === "ICLOUD") return "MAIL";
  return null;
}

/** The owner's account of that kind in status ok (null when none is usable). */
export async function accountForOwner(
  ownerEmail: string,
  kind: "email" | "linkedin",
): Promise<UnipileAccount | null> {
  const snap = await db.collection("unipileAccounts").where("ownerEmail", "==", ownerEmail.toLowerCase()).get();
  const list = snap.docs.map((d) => d.data() as UnipileAccount);
  return list.find((a) => a.status === "ok" && (kind === "linkedin") === (a.provider === "LINKEDIN")) ?? null;
}

/** users.channelsConnected = an ok LinkedIn account AND an ok e-mail account. */
export async function recomputeChannelsConnected(ownerEmail: string): Promise<void> {
  const [li, em] = await Promise.all([accountForOwner(ownerEmail, "linkedin"), accountForOwner(ownerEmail, "email")]);
  const ref = db.doc(`users/${ownerEmail.toLowerCase()}`);
  if (!(await ref.get()).exists) return;
  await ref.update({ channelsConnected: !!li && !!em });
}

type StoredAccount = UnipileAccount & { lastTransitionAt?: Timestamp };

/**
 * Sends the disconnect notifications for one disconnect episode. Ids are deterministic
 * (account, transition time, recipient), so retries and concurrent deliveries never duplicate.
 */
async function notifyDisconnected(a: StoredAccount): Promise<void> {
  const s = await getSettings();
  const what = a.provider === "LINKEDIN" ? "LinkedIn" : "e-mail";
  const targets = new Map<string, string>();
  for (const m of s.masterEmails) targets.set(m.toLowerCase(), `A conta de ${what} de ${a.ownerEmail} desconectou`);
  targets.set(a.ownerEmail, `Sua conta do ${what} desconectou; reconecte em Minhas contas`);
  const at = a.lastTransitionAt?.toMillis() ?? 0;
  for (const [to, message] of targets) {
    try {
      await db.doc(`notifications/acct_${a.accountId}_disc_${at}_${to}`).create({
        to,
        kind: "account_disconnected",
        message,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (e) {
      if ((e as { code?: unknown }).code !== 6) throw e; // 6 = ALREADY_EXISTS: already sent
    }
  }
}

async function resumePaused(ownerEmail: string, now: Date): Promise<void> {
  const snap = await db
    .collection("enrollments")
    .where("ownerEmail", "==", ownerEmail)
    .where("status", "==", "paused")
    .where("pauseReason", "==", "conta_desconectada")
    .get();
  for (const d of snap.docs) {
    try {
      await resumeEnrollment(d.id, "sistema", now);
    } catch (e) {
      logger.warn("resume after reconnect failed", { enrollmentId: d.id, error: (e as Error).message });
    }
  }
}

/** Applies a Unipile account status (webhook account_status / notify). Unknown accounts and statuses are ignored. */
export async function handleAccountStatus(
  accountId: string,
  rawStatus: string,
  now: Date,
  hooks: { afterStatusWrite?: () => Promise<void> } = {},
): Promise<void> {
  const next = STATUS_MAP[String(rawStatus).toUpperCase()];
  if (!next) {
    logger.warn("unknown unipile account status", { status: rawStatus });
    return;
  }
  const ref = db.doc(`unipileAccounts/${accountId}`);
  // The transition is decided and stored atomically; notifications are keyed on it, so a retry
  // after a partial failure re-sends what is missing and concurrent deliveries do not duplicate.
  const account = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const cur = snap.data() as StoredAccount;
    const patch: Record<string, unknown> = { status: next, updatedAt: Timestamp.fromDate(now) };
    if (next === "disconnected" && cur.status !== "disconnected") patch.lastTransitionAt = Timestamp.fromDate(now);
    tx.update(ref, patch);
    return { ...cur, ...patch } as StoredAccount;
  });
  if (!account) return;
  await hooks.afterStatusWrite?.();
  await recomputeChannelsConnected(account.ownerEmail);
  if (next === "disconnected") await notifyDisconnected(account);
  if (next === "ok") await resumePaused(account.ownerEmail, now);
}

/** Core of the notify_url callback. Returns the HTTP status to answer with. */
export async function processAccountNotify(
  req: { token: unknown; body: unknown },
  secret: string,
  client: UnipileClient,
  now: Date,
): Promise<{ status: number }> {
  if (!secretsMatch(req.token, secret)) return { status: 403 };
  const b = (req.body ?? {}) as { status?: unknown; account_id?: unknown; name?: unknown };
  if (typeof b.account_id !== "string" || !b.account_id || typeof b.name !== "string" || typeof b.status !== "string") {
    return { status: 200 };
  }
  const owner = b.name.trim().toLowerCase();
  if (!owner || !(await db.doc(`users/${owner}`).get()).exists) return { status: 200 };
  if (STATUS_MAP[b.status.toUpperCase()] !== "ok") return { status: 200 };

  const acc = await client.getAccount(b.account_id);
  const provider = providerOf(acc.type);
  if (!provider) return { status: 200 };
  const ref = db.doc(`unipileAccounts/${b.account_id}`);
  const prev = (await ref.get()).data() as UnipileAccount | undefined;
  await ref.set(
    {
      accountId: b.account_id,
      ownerEmail: owner,
      provider,
      status: prev?.status ?? "connecting",
      providerUserId: acc.providerUserId,
      displayName: acc.name,
      nextActionAt: prev?.nextActionAt ?? null,
      updatedAt: Timestamp.fromDate(now),
    },
    { merge: true },
  );
  await handleAccountStatus(b.account_id, b.status, now);
  return { status: 200 };
}

function validReturnOrigin(raw: unknown): string {
  const pinned = process.env.WEB_ORIGIN;
  const input = typeof raw === "string" && raw ? raw : pinned;
  let u: URL;
  try {
    u = new URL(String(input));
  } catch {
    throw bad("returnUrl inválido");
  }
  const local = u.protocol === "http:" && u.hostname === "localhost" && process.env.FUNCTIONS_EMULATOR === "true";
  if (u.protocol !== "https:" && !local) throw bad("returnUrl inválido");
  if (pinned && !local && u.origin !== new URL(pinned).origin) throw bad("returnUrl inválido");
  return u.origin;
}

export async function createConnectLinkImpl(
  actor: Actor,
  input: { provider?: unknown; reconnectAccountId?: unknown; returnUrl?: unknown },
  client: UnipileClient,
  secret: string,
  now: Date = new Date(),
): Promise<{ url: string }> {
  if (input?.provider !== "LINKEDIN" && input?.provider !== "EMAIL") throw bad("provider inválido");
  const origin = validReturnOrigin(input.returnUrl);
  let reconnectAccount: string | undefined;
  if (input.reconnectAccountId !== undefined && input.reconnectAccountId !== null) {
    if (typeof input.reconnectAccountId !== "string" || !input.reconnectAccountId) {
      throw bad("reconnectAccountId inválido");
    }
    const snap = await db.doc(`unipileAccounts/${input.reconnectAccountId}`).get();
    if (!snap.exists) throw new HttpsError("not-found", "Conta não encontrada");
    if ((snap.data() as UnipileAccount).ownerEmail !== actor.email) {
      throw new HttpsError("permission-denied", "Esta conta pertence a outro usuário");
    }
    reconnectAccount = input.reconnectAccountId;
  }
  return client.createHostedAuthLink({
    type: reconnectAccount ? "reconnect" : "create",
    providers: [input.provider === "LINKEDIN" ? "LINKEDIN" : "GOOGLE"],
    name: actor.email,
    notifyUrl: `${functionUrl("unipileAccountNotify")}?token=${encodeURIComponent(secret)}`,
    successRedirectUrl: `${origin}/contas?conectado=1`,
    failureRedirectUrl: `${origin}/contas?erro=1`,
    reconnectAccount,
    expiresOn: new Date(now.getTime() + LINK_TTL_MS),
  });
}

export const ACCOUNT_STATUS_EVENTS = [
  "creation_success",
  "creation_fail",
  "deleted",
  "reconnected",
  "sync_success",
  "stopped",
  "ok",
  "connecting",
  "error",
  "credentials",
  "permissions",
];
const WEBHOOKS: Array<{ name: string; source: string; events: string[] }> = [
  { name: "crm-messaging", source: "messaging", events: ["message_received"] },
  { name: "crm-users", source: "users", events: ["new_relation"] },
  { name: "crm-account-status", source: "account_status", events: ACCOUNT_STATUS_EVENTS },
  { name: "crm-email", source: "email", events: ["mail_received", "mail_sent"] },
  { name: "crm-email-tracking", source: "email_tracking", events: ["mail_opened", "mail_link_clicked"] },
];

/** Creates the CRM webhooks that do not exist yet (matched by name). */
export async function registerUnipileWebhooksImpl(
  client: UnipileClient,
  secret: string,
  requestUrl: string,
): Promise<{ created: string[]; existing: string[] }> {
  const have = new Set((await client.listWebhooks()).map((w) => w.name));
  const created: string[] = [];
  const existing: string[] = [];
  for (const w of WEBHOOKS) {
    if (have.has(w.name)) {
      existing.push(w.name);
      continue;
    }
    await client.createWebhook({
      ...w,
      requestUrl,
      headers: [
        { key: "Content-Type", value: "application/json" },
        { key: "Unipile-Auth", value: secret },
      ],
    });
    created.push(w.name);
  }
  return { created, existing };
}

const clientFromSecrets = () => createUnipileClient(UNIPILE_DSN.value(), UNIPILE_API_KEY.value());
const opts = { region: REGION, secrets: [UNIPILE_API_KEY, UNIPILE_DSN, UNIPILE_WEBHOOK_SECRET] };

export const createConnectLink = onCall(opts, async (req) =>
  createConnectLinkImpl(await requireUser(req), req.data ?? {}, clientFromSecrets(), UNIPILE_WEBHOOK_SECRET.value()),
);

export const registerUnipileWebhooks = onCall(opts, async (req) => {
  await requireMaster(req);
  return registerUnipileWebhooksImpl(
    clientFromSecrets(),
    UNIPILE_WEBHOOK_SECRET.value(),
    functionUrl("unipileWebhook"),
  );
});
