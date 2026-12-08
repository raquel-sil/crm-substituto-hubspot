import { logger } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { REGION, UNIPILE_API_KEY, UNIPILE_DSN, UNIPILE_WEBHOOK_SECRET } from "../config";
import { createUnipileClient } from "../integrations/unipile";
import { processAccountNotify } from "../services/accounts";

/** notify_url of the Unipile hosted auth wizard; authenticated by ?token=UNIPILE_WEBHOOK_SECRET. */
export const unipileAccountNotify = onRequest(
  { region: REGION, secrets: [UNIPILE_API_KEY, UNIPILE_DSN, UNIPILE_WEBHOOK_SECRET] },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("method not allowed");
      return;
    }
    try {
      const r = await processAccountNotify(
        { token: req.query.token, body: req.body },
        UNIPILE_WEBHOOK_SECRET.value(),
        createUnipileClient(UNIPILE_DSN.value(), UNIPILE_API_KEY.value()),
        new Date(),
      );
      res.status(r.status).send(r.status === 200 ? "ok" : "forbidden");
    } catch (e) {
      logger.error("unipileAccountNotify failed", { error: (e as Error).message });
      res.status(500).send("error"); // Unipile retries
    }
  },
);
