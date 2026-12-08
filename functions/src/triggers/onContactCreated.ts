import { logger } from "firebase-functions/v2";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { HttpsError } from "firebase-functions/v2/https";
import { REGION } from "../config";
import { enrollContact } from "../services/enrollment";
import { getSettings } from "../services/firestore";

/**
 * Enrolls a newly created non-HubSpot contact in the default cadence. Refusals and configuration
 * errors (HttpsError: deleted cadence, no steps, contact gone) are only logged. Anything else
 * (contention, UNAVAILABLE, a failed enqueue) is rethrown so the trigger retries: a retry cannot
 * double-enroll, because enrollContact refuses a contact with activeEnrollmentId ('already_enrolled'),
 * and a step whose enqueue failed after the commit is recovered by the sweeper.
 */
export async function autoEnrollContact(
  contactId: string,
  contact: { source?: string } | undefined,
  now: Date = new Date(),
): Promise<void> {
  if (!contact || contact.source === "hubspot") return;
  const { defaultCadenceId } = await getSettings();
  if (!defaultCadenceId) return;
  try {
    const r = await enrollContact(contactId, defaultCadenceId, "sistema", now);
    if ("refused" in r) logger.info("autoEnroll refused", { contactId, defaultCadenceId, reason: r.refused });
  } catch (err) {
    if (!(err instanceof HttpsError)) throw err; // transient: the trigger retries
    logger.error("autoEnroll failed", { contactId, code: err.code });
  }
}

export const onContactCreated = onDocumentCreated({ region: REGION, document: "contacts/{id}", retry: true }, async (event) => {
  await autoEnrollContact(event.params.id, event.data?.data() as { source?: string } | undefined);
});
