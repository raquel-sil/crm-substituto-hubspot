import { createHash } from "node:crypto";
import { logger } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN, REGION, UNIPILE_WEBHOOK_SECRET } from "../config";
import { createApolloClient } from "../integrations/apollo";
import { ACCOUNT_STATUS_EVENTS as STATUS_EVENT_LIST, handleAccountStatus } from "../services/accounts";
import { db } from "../services/firestore";
import { handleInbound, type InboundDeps } from "../services/inbound";
import { onQualifiedEngagement } from "../services/phone";
import { onEmailOpened, onInvitationAccepted, onLinkClicked } from "../services/tracking";
import { secretsMatch } from "./urls";

type Body = Record<string, unknown>;
const ACCOUNT_STATUS_EVENTS = new Set(STATUS_EVENT_LIST);

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const obj = (v: unknown): Body => (v && typeof v === "object" ? (v as Body) : {});

/**
 * Dedupe key. From event_id when present; otherwise a hash of source + event + the object id
 * (email_id / message_id / account_id, plus the url / provider id that tell apart events of one
 * object) + date.
 */
export function webhookKey(b: Body): string {
  const parts = str(b.event_id)
    ? ["id", String(b.event_id)]
    : [
        b.source, b.event, b.email_id, b.message_id, b.account_id, b.tracking_id, b.url, b.user_provider_id, b.date ?? b.timestamp,
      ].map((x) => String(x ?? ""));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Builds the real deps lazily (inside the handler, never at import). Tests pass their own. */
export type WebhookDepsFactory = () => InboundDeps;

async function isOwnAddress(accountId: string, address: string): Promise<boolean> {
  const a = (await db.doc(`unipileAccounts/${accountId}`).get()).data() as
    | { providerUserId?: string | null; ownerEmail?: string }
    | undefined;
  const mine = [a?.providerUserId, a?.ownerEmail].map((x) => (x ?? "").trim().toLowerCase());
  return mine.includes(address.trim().toLowerCase());
}

/** Account status payload (nested AccountStatus, or flat), or null for any other webhook. */
function parseStatus(b: Body): { accountId: string; status: string } | null {
  const nested = obj(b.AccountStatus);
  const nestedId = str(nested.account_id);
  if (nestedId) return str(nested.message) ? { accountId: nestedId, status: nested.message as string } : null;
  const flat =
    typeof b.event === "string" && ACCOUNT_STATUS_EVENTS.has(b.event.toLowerCase())
      ? b.event
      : b.event === undefined && str(b.account_type) && str(b.message)
        ? (b.message as string)
        : undefined;
  const id = str(b.account_id);
  return flat && id ? { accountId: id, status: flat } : null;
}

async function route(b: Body, key: string, deps: InboundDeps, now: Date): Promise<void> {
  const accountId = str(b.account_id) ?? "";
  switch (b.event) {
    case "mail_opened":
      return onEmailOpened({ key, label: str(b.label), trackingId: str(b.tracking_id), date: str(b.date) }, now);
    case "mail_link_clicked":
      return onLinkClicked(
        { key, label: str(b.label), trackingId: str(b.tracking_id), url: str(b.url), date: str(b.date) },
        deps,
        now,
      );
    case "new_relation":
      return onInvitationAccepted(
        { key, accountId, providerId: str(b.user_provider_id), publicIdentifier: str(b.user_public_identifier) },
        deps,
        now,
      );
    case "mail_received": {
      const from = str(obj(b.from_attendee).identifier);
      const inboundId = str(b.email_id) ?? str(b.message_id) ?? str(b.provider_id);
      if (!from || !inboundId) return logger.warn("mail_received without sender or id ignored");
      return handleInbound(
        {
          channel: "email",
          accountId,
          inboundId,
          fromIdentifier: from,
          text: str(b.body_plain) ?? str(b.body) ?? "",
          subject: str(b.subject),
          inReplyTo: str(obj(b.in_reply_to).message_id),
          senderIsAccountOwner: await isOwnAddress(accountId, from),
        },
        deps,
        now,
      );
    }
    case "message_received": {
      const sender = str(obj(b.sender).attendee_provider_id);
      const inboundId = str(b.message_id);
      if (!sender || !inboundId) return logger.warn("message_received without sender or id ignored");
      const me = str(obj(b.account_info).user_id);
      return handleInbound(
        {
          channel: "linkedin",
          accountId,
          inboundId,
          fromIdentifier: sender,
          text: str(b.message) ?? "",
          chatId: str(b.chat_id),
          senderIsAccountOwner: !!me && me === sender,
        },
        deps,
        now,
      );
    }
    case "mail_sent": // already recorded when the step sent it (Task 9)
      return;
    default:
      logger.warn("unipile webhook with unknown event ignored", { event: str(b.event) });
      return;
  }
}

/**
 * Core of the Unipile webhook. 401 on a wrong Unipile-Auth.
 *
 * Account status payloads skip the dedupe: they carry no event id or date, so no key could tell a
 * repeated delivery from CREDENTIALS -> OK -> CREDENTIALS, and handleAccountStatus is already
 * transactional and idempotent (deterministic notification ids).
 *
 * Everything else: webhookEvents/{key} is a marker with a status ('processing' -> 'done'). A
 * redelivery of a 'done' event does nothing; otherwise it proceeds. Handlers write only
 * create-or-skip docs with ids derived from the key, so a failure rethrows (500, Unipile
 * redelivers, up to 5 times) and the retry completes the work without duplicates.
 */
export async function processUnipileWebhook(
  req: { auth: unknown; body: unknown },
  secret: string,
  deps: WebhookDepsFactory,
  now: Date,
): Promise<{ status: number }> {
  if (!secretsMatch(req.auth, secret)) return { status: 401 };
  const b = obj(req.body);
  const status = parseStatus(b);
  if (status) {
    await handleAccountStatus(status.accountId, status.status, now);
    return { status: 200 };
  }
  const key = webhookKey(b);
  const marker = db.doc(`webhookEvents/${key}`);
  const done = await db.runTransaction(async (tx) => {
    const snap = await tx.get(marker);
    if (!snap.exists) tx.create(marker, { status: "processing", event: str(b.event) ?? null, at: now });
    return snap.exists && snap.data()?.status === "done";
  });
  if (done) return { status: 200 };
  await route(b, key, deps(), now);
  await marker.update({ status: "done" });
  return { status: 200 };
}

const productionDeps: WebhookDepsFactory = () => ({
  onQualifiedEngagement,
  phone: { apollo: createApolloClient(APOLLO_API_KEY.value()), token: APOLLO_WEBHOOK_TOKEN.value() },
});

/** Target of the CRM webhooks created by registerUnipileWebhooks; header Unipile-Auth = UNIPILE_WEBHOOK_SECRET. */
export const unipileWebhook = onRequest(
  { region: REGION, secrets: [UNIPILE_WEBHOOK_SECRET, APOLLO_API_KEY, APOLLO_WEBHOOK_TOKEN] },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("method not allowed");
      return;
    }
    try {
      const r = await processUnipileWebhook(
        { auth: req.get("Unipile-Auth"), body: req.body },
        UNIPILE_WEBHOOK_SECRET.value(),
        productionDeps,
        new Date(),
      );
      res.status(r.status).send(r.status === 200 ? "ok" : "unauthorized");
    } catch (e) {
      logger.error("unipileWebhook failed", { error: (e as Error).message });
      res.status(500).send("error"); // Unipile retries (up to 5 times)
    }
  },
);
