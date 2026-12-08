import type { RotationState, Settings, UserDoc } from "@crm/shared";

export function isEligible(u: UserDoc, s: Settings): boolean {
  return (
    u.active &&
    u.inRotation &&
    u.activeLeadCount < u.maxActiveLeads &&
    (!s.requireConnectedChannels || u.channelsConnected)
  );
}

/** Smooth weighted round-robin. Pure: does not mutate `state`. */
export function pickNextSdr(
  users: UserDoc[],
  state: RotationState,
  s: Settings,
): { email: string; next: RotationState } | null {
  const eligible = users.filter((u) => isEligible(u, s));
  if (eligible.length === 0) return null;

  const current: Record<string, number> = { ...state.current };
  let total = 0;
  for (const u of eligible) {
    current[u.email] = (current[u.email] ?? 0) + u.rotationWeight;
    total += u.rotationWeight;
  }

  let best = eligible[0]!.email;
  for (const u of eligible) {
    const c = current[u.email]!;
    const bc = current[best]!;
    if (c > bc || (c === bc && u.email < best)) best = u.email;
  }
  current[best] = current[best]! - total;
  return { email: best, next: { current } };
}
