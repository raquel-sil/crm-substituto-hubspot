import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "@crm/shared";

describe("mergeSettings", () => {
  it("returns the defaults when nothing is stored", () => {
    expect(mergeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it("overrides stored fields and keeps the other defaults", () => {
    const merged = mergeSettings({ monthlyCreditCap: 500 });
    expect(merged.monthlyCreditCap).toBe(500);
    expect(merged.masterEmails).toEqual(["comercial@startrh.io"]);
  });

  it("has the phase 2 defaults", () => {
    expect(DEFAULT_SETTINGS.limits).toEqual({
      invitesPerDay: 15,
      invitesPerWeek: 80,
      messagesPerDay: 40,
      commentsPerDay: 15,
      profileViewsPerDay: 80,
      emailsPerDay: 100,
      minSpacingSeconds: 120,
      maxSpacingSeconds: 480,
    });
    expect(DEFAULT_SETTINGS.businessHours).toEqual({ start: "09:00", end: "18:00" });
    expect(DEFAULT_SETTINGS.defaultCadenceId).toBeNull();
    expect(DEFAULT_SETTINGS.connectionWaitBusinessDays).toBe(10);
    expect(DEFAULT_SETTINGS.oooPauseDays).toBe(7);
    expect(DEFAULT_SETTINGS.oooMaxResumes).toBe(2);
    expect(DEFAULT_SETTINGS.replyEscalationBusinessHours).toBe(4);
    expect(DEFAULT_SETTINGS.botClickMinSeconds).toBe(30);
    expect(DEFAULT_SETTINGS.unipileAccountCap).toBe(10);
    expect(DEFAULT_SETTINGS.geminiModel).toBe("gemini-3.8-flash");
  });

  it("older stored settings docs fall back to the phase 2 defaults", () => {
    const merged = mergeSettings({ monthlyCreditCap: 500 });
    expect(merged.limits).toEqual(DEFAULT_SETTINGS.limits);
    expect(merged.businessHours).toEqual(DEFAULT_SETTINGS.businessHours);
    expect(mergeSettings({ limits: { ...DEFAULT_SETTINGS.limits, invitesPerDay: 5 } }).limits.invitesPerDay).toBe(5);
  });
});
