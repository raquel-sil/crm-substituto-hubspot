import { createHash, timingSafeEqual } from "node:crypto";
import { REGION } from "../config";

/** Public URL of a function (used for Unipile notify_url / webhook targets). */
export function functionUrl(name: string): string {
  const project = process.env.GCLOUD_PROJECT;
  if (!project) throw new Error("GCLOUD_PROJECT is not set");
  return `https://${REGION}-${project}.cloudfunctions.net/${name}`;
}

/** Constant-time string comparison (both sides hashed to equal-length buffers first). */
export function secretsMatch(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || !expected) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(given), h(expected));
}
