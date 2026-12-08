import { HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import type { Role, Settings } from "@crm/shared";
import { getSettings } from "../services/firestore";

export function roleFor(email: string, s: Settings): Role {
  const e = email.toLowerCase();
  return s.masterEmails.some((m) => m.toLowerCase() === e) ? "master" : "sdr";
}

export function isAllowedEmail(email: string | undefined, s: Settings): email is string {
  return !!email && email.toLowerCase().endsWith("@" + s.allowedDomain.toLowerCase());
}

export function assertAllowedEmail(
  email: string | undefined,
  emailVerified: boolean,
  s: Settings,
): void {
  if (!emailVerified || !isAllowedEmail(email, s)) {
    throw new HttpsError("permission-denied", `Use sua conta @${s.allowedDomain}`);
  }
}

export async function requireUser(req: CallableRequest): Promise<{ email: string; role: Role }> {
  if (!req.auth) throw new HttpsError("unauthenticated", "Login necessário");
  const email = (req.auth.token.email as string | undefined)?.toLowerCase();
  const s = await getSettings();
  assertAllowedEmail(email, req.auth.token.email_verified === true, s);
  // Role comes from current settings, not the (possibly stale) session claim.
  return { email: email!, role: roleFor(email!, s) };
}

export async function requireMaster(req: CallableRequest): Promise<{ email: string; role: Role }> {
  const u = await requireUser(req);
  if (u.role !== "master") throw new HttpsError("permission-denied", "Apenas master");
  return u;
}
