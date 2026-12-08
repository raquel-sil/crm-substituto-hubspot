import { describe, expect, it } from "vitest";
import { isLikelyBotClick } from "../../src/domain/clickFilter";

const s = { botClickMinSeconds: 30 };
const sentAt = new Date("2026-12-10T15:00:00Z");
const at = (sec: number) => new Date(sentAt.getTime() + sec * 1000);

describe("isLikelyBotClick", () => {
  it("click sooner than botClickMinSeconds after the send is a bot", () => {
    expect(isLikelyBotClick({ clickAt: at(10), sentAt, recentClicks: [] }, s)).toBe(true);
  });
  it("click after the minimum with no other clicks is human", () => {
    expect(isLikelyBotClick({ clickAt: at(300), sentAt, recentClicks: [] }, s)).toBe(false);
  });
  it("exactly the minimum is not a bot", () => {
    expect(isLikelyBotClick({ clickAt: at(30), sentAt, recentClicks: [] }, s)).toBe(false);
  });
  it("two different urls within 5 s is a bot", () => {
    const r = [{ url: "https://a.com/x", at: at(300) }];
    expect(isLikelyBotClick({ clickAt: at(302), sentAt, recentClicks: r, url: "https://a.com/y" }, s)).toBe(true);
  });
  it("same url twice, or different urls more than 5 s apart, is human", () => {
    const r = [{ url: "https://a.com/x", at: at(300) }];
    expect(isLikelyBotClick({ clickAt: at(302), sentAt, recentClicks: r, url: "https://a.com/x" }, s)).toBe(false);
    expect(isLikelyBotClick({ clickAt: at(320), sentAt, recentClicks: r, url: "https://a.com/y" }, s)).toBe(false);
  });
  it("respects the configured minimum", () => {
    expect(isLikelyBotClick({ clickAt: at(40), sentAt, recentClicks: [] }, { botClickMinSeconds: 60 })).toBe(true);
  });
});
