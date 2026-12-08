import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";
import { db } from "../../src/services/firestore";
import { reserveCredits } from "../../src/services/creditLedger";

const CLEAR_URL =
  "http://127.0.0.1:8080/emulator/v1/projects/demo-startrh/databases/(default)/documents";

beforeEach(async () => {
  await fetch(CLEAR_URL, { method: "DELETE" });
  await db.doc("config/settings").set({
    ...DEFAULT_SETTINGS,
    monthlyCreditCap: 20,
    phoneReserve: 0,
    masterEmails: ["master@startrh.io"],
  });
});

describe("reserveCredits", () => {
  it("concurrent reservations never exceed cap", async () => {
    const now = new Date("2026-12-10T15:00:00Z");
    const results = await Promise.all(
      Array.from({ length: 30 }, () => reserveCredits("email", now)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(20);

    const doc = await db.doc("creditUsage/2026-12").get();
    expect(doc.data()?.emailSpent).toBe(20);
    expect(doc.data()?.warned80).toBe(true);
    expect(doc.data()?.warned100).toBe(true);

    const notes = await db.collection("notifications").get();
    const kinds = notes.docs.map((d) => d.data().kind).sort();
    expect(kinds).toEqual(["credit_100", "credit_80"]);
    expect(notes.docs.every((d) => d.data().to === "master@startrh.io" && d.data().read === false)).toBe(true);
  }, 60_000);
});
