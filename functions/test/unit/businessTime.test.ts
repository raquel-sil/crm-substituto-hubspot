import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@crm/shared";
import {
  addBusinessDays,
  addBusinessHours,
  localDateKeys,
  nextBusinessDayOpening,
  nextBusinessMoment,
  randomSpacingSeconds,
} from "../../src/domain/businessTime";

const s = DEFAULT_SETTINGS;
// São Paulo is UTC-3 (no DST). 2026-12-07 is a Monday.
const sp = (iso: string) => new Date(`${iso}-03:00`);

describe("nextBusinessMoment", () => {
  it("returns the same instant when inside the window", () => {
    const d = sp("2026-12-09T10:15:00");
    expect(nextBusinessMoment(d, s).getTime()).toBe(d.getTime());
  });
  it("Saturday 10:00 -> Monday 09:00", () => {
    expect(nextBusinessMoment(sp("2026-12-12T10:00:00"), s).toISOString()).toBe(
      sp("2026-12-14T09:00:00").toISOString(),
    );
  });
  it("Wednesday 20:00 -> Thursday 09:00", () => {
    expect(nextBusinessMoment(sp("2026-12-09T20:00:00"), s).toISOString()).toBe(
      sp("2026-12-10T09:00:00").toISOString(),
    );
  });
  it("Wednesday 07:00 -> same day 09:00", () => {
    expect(nextBusinessMoment(sp("2026-12-09T07:00:00"), s).toISOString()).toBe(
      sp("2026-12-09T09:00:00").toISOString(),
    );
  });
  it("window is [start, end): exactly 18:00 is outside, 09:00 is inside", () => {
    expect(nextBusinessMoment(sp("2026-12-09T18:00:00"), s).toISOString()).toBe(
      sp("2026-12-10T09:00:00").toISOString(),
    );
    const open = sp("2026-12-09T09:00:00");
    expect(nextBusinessMoment(open, s).getTime()).toBe(open.getTime());
  });
  it("Friday evening -> Monday 09:00", () => {
    expect(nextBusinessMoment(sp("2026-12-11T19:00:00"), s).toISOString()).toBe(
      sp("2026-12-14T09:00:00").toISOString(),
    );
  });
});

describe("addBusinessDays", () => {
  it("Friday 17:30 + 1 -> Monday 17:30", () => {
    expect(addBusinessDays(sp("2026-12-11T17:30:00"), 1, s).toISOString()).toBe(
      sp("2026-12-14T17:30:00").toISOString(),
    );
  });
  it("Monday 10:00 + 5 -> next Monday 10:00", () => {
    expect(addBusinessDays(sp("2026-12-07T10:00:00"), 5, s).toISOString()).toBe(
      sp("2026-12-14T10:00:00").toISOString(),
    );
  });
  it("result outside window is moved to next opening", () => {
    expect(addBusinessDays(sp("2026-12-09T19:00:00"), 1, s).toISOString()).toBe(
      sp("2026-12-11T09:00:00").toISOString(),
    );
  });
  it("0 days applies only nextBusinessMoment", () => {
    expect(addBusinessDays(sp("2026-12-12T10:00:00"), 0, s).toISOString()).toBe(
      sp("2026-12-14T09:00:00").toISOString(),
    );
  });
});

describe("addBusinessHours", () => {
  it("Tuesday 16:00 + 4h -> Wednesday 11:00", () => {
    expect(addBusinessHours(sp("2026-12-08T16:00:00"), 4, s).toISOString()).toBe(
      sp("2026-12-09T11:00:00").toISOString(),
    );
  });
  it("within the same day", () => {
    expect(addBusinessHours(sp("2026-12-08T10:00:00"), 2, s).toISOString()).toBe(
      sp("2026-12-08T12:00:00").toISOString(),
    );
  });
  it("starts from next opening when outside, skipping the weekend", () => {
    expect(addBusinessHours(sp("2026-12-11T17:00:00"), 3, s).toISOString()).toBe(
      sp("2026-12-14T11:00:00").toISOString(),
    );
  });
  it("spans more than a full day", () => {
    expect(addBusinessHours(sp("2026-12-07T09:00:00"), 20, s).toISOString()).toBe(
      sp("2026-12-09T11:00:00").toISOString(),
    );
  });
});

describe("randomSpacingSeconds", () => {
  it("rnd=0 -> min", () => expect(randomSpacingSeconds(s, () => 0)).toBe(120));
  it("rnd=0.999 -> at most max", () => {
    const v = randomSpacingSeconds(s, () => 0.999);
    expect(v).toBeLessThanOrEqual(480);
    expect(v).toBeGreaterThan(470);
  });
});

describe("nextBusinessDayOpening", () => {
  it("Thursday 12:00 +1 -> Friday 09:00", () => {
    expect(nextBusinessDayOpening(sp("2026-12-10T12:00:00"), 1, s).toISOString()).toBe(
      sp("2026-12-11T09:00:00").toISOString(),
    );
  });
  it("Friday 12:00 +1 -> Monday 09:00", () => {
    expect(nextBusinessDayOpening(sp("2026-12-11T12:00:00"), 1, s).toISOString()).toBe(
      sp("2026-12-14T09:00:00").toISOString(),
    );
  });
  it("uses the local date: Wednesday 22:00 local (Thursday UTC) +5 -> Monday 09:00", () => {
    expect(nextBusinessDayOpening(sp("2026-12-09T22:00:00"), 5, s).toISOString()).toBe(
      sp("2026-12-14T09:00:00").toISOString(),
    );
  });
});

describe("localDateKeys", () => {
  it("uses the timezone, not UTC", () => {
    expect(localDateKeys(new Date("2026-12-10T01:00:00Z"), s.timezone)).toEqual({
      dayKey: "2026-12-09",
      weekKey: "2026-W50",
      weekday: 3,
    });
  });
  it("ISO week across years: 2027-01-01 (Friday) is 2026-W53", () => {
    expect(localDateKeys(sp("2027-01-01T12:00:00"), s.timezone).weekKey).toBe("2026-W53");
  });
});
