import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type RotationState, type Settings, type UserDoc } from "@crm/shared";
import { isEligible, pickNextSdr } from "../../src/domain/rotation";

const ts = { seconds: 0, nanoseconds: 0, toDate: () => new Date(0) };
const user = (email: string, over: Partial<UserDoc> = {}): UserDoc => ({
  email,
  uid: null,
  name: email,
  active: true,
  inRotation: true,
  rotationWeight: 1,
  maxActiveLeads: 10,
  activeLeadCount: 0,
  channelsConnected: true,
  createdAt: ts,
  ...over,
});
const A = "a@startrh.io";
const B = "b@startrh.io";

function run(users: UserDoc[], n: number, s: Settings = DEFAULT_SETTINGS): string[] {
  let state: RotationState = { current: {} };
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = pickNextSdr(users, state, s);
    if (!r) throw new Error("no pick");
    out.push(r.email);
    state = r.next;
  }
  return out;
}

describe("pickNextSdr", () => {
  it("alternates with equal weights", () => {
    expect(run([user(A), user(B)], 4)).toEqual([A, B, A, B]);
  });
  it("respects weights", () => {
    const picks = run([user(A, { rotationWeight: 2 }), user(B)], 3);
    expect(picks.filter((e) => e === A)).toHaveLength(2);
    expect(picks.filter((e) => e === B)).toHaveLength(1);
  });
  it("never picks inactive, out-of-rotation or full users", () => {
    const users = [
      user("x@startrh.io", { active: false }),
      user("y@startrh.io", { inRotation: false }),
      user("z@startrh.io", { activeLeadCount: 10, maxActiveLeads: 10 }),
      user(B),
    ];
    expect(run(users, 3)).toEqual([B, B, B]);
  });
  it("handles channelsConnected per setting", () => {
    const u = user(A, { channelsConnected: false });
    expect(isEligible(u, { ...DEFAULT_SETTINGS, requireConnectedChannels: true })).toBe(false);
    expect(isEligible(u, { ...DEFAULT_SETTINGS, requireConnectedChannels: false })).toBe(true);
  });
  it("returns null with no eligible users", () => {
    expect(pickNextSdr([user(A, { active: false })], { current: {} }, DEFAULT_SETTINGS)).toBeNull();
    expect(pickNextSdr([], { current: {} }, DEFAULT_SETTINGS)).toBeNull();
  });
  it("does not mutate the input state", () => {
    const state: RotationState = { current: { [A]: 0 } };
    pickNextSdr([user(A), user(B)], state, DEFAULT_SETTINGS);
    expect(state).toEqual({ current: { [A]: 0 } });
  });
});
