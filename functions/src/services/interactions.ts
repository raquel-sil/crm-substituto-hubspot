import { Timestamp, type Transaction } from "firebase-admin/firestore";
import type { Interaction } from "@crm/shared";
import { describeInteraction, type InteractionDetails } from "../domain/interactionText";
import { db } from "./firestore";

/**
 * The brief's `Omit<Interaction, 'at' | 'description'> & { at; details }`, with `channel`
 * (default 'system'), `weak` and `suspectedBot` (default false) optional.
 */
export type RecordInteractionInput = Omit<Interaction, "at" | "description" | "channel" | "weak" | "suspectedBot"> &
  Partial<Pick<Interaction, "channel" | "weak" | "suspectedBot">> & {
    at: Date;
    details: InteractionDetails;
    /** Deterministic doc id: the write becomes create-or-skip, so a retry adds no duplicate. */
    id?: string;
  };

/**
 * Writes interactions/{autoId} with the description from describeInteraction and returns its id.
 * Pass `tx` to write inside a transaction (the write is queued on it, so call it after all reads).
 */
export async function recordInteraction(input: RecordInteractionInput, tx?: Transaction): Promise<string> {
  const ref = input.id ? db.doc(`interactions/${input.id}`) : db.collection("interactions").doc();
  const suspectedBot = input.suspectedBot ?? input.details.suspectedBot ?? false; // one value for flag and text
  const doc: Interaction = {
    at: Timestamp.fromDate(input.at),
    kind: input.kind,
    channel: input.channel ?? "system",
    contactId: input.contactId,
    companyDomain: input.companyDomain,
    ownerEmail: input.ownerEmail,
    enrollmentId: input.enrollmentId,
    description: describeInteraction(input.kind, { ...input.details, suspectedBot }),
    weak: input.weak ?? false,
    suspectedBot,
  };
  if (tx) tx.create(ref, doc);
  else if (input.id) {
    try {
      await ref.create(doc);
    } catch (e) {
      if ((e as { code?: unknown }).code !== 6) throw e; // 6 = ALREADY_EXISTS: written by an earlier attempt
    }
  } else await ref.create(doc);
  return ref.id;
}
