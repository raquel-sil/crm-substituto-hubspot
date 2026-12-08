import { logger } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { APOLLO_WEBHOOK_TOKEN, REGION } from "../config";
import { handleApolloPhoneWebhook } from "../services/phone";

/** Target of Apollo's phone reveal; authenticated by ?token=APOLLO_WEBHOOK_TOKEN. */
export const apolloPhoneWebhook = onRequest({ region: REGION, secrets: [APOLLO_WEBHOOK_TOKEN] }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).send("method not allowed");
    return;
  }
  try {
    const r = await handleApolloPhoneWebhook(
      { token: req.query.token, body: req.body },
      APOLLO_WEBHOOK_TOKEN.value(),
      new Date(),
    );
    res.status(r.status).send(r.status === 200 ? "ok" : "forbidden");
  } catch (e) {
    logger.error("apolloPhoneWebhook failed", { error: (e as Error).message });
    res.status(500).send("error"); // Apollo may retry
  }
});
