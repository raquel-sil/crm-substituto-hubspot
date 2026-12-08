import type { Settings } from "@crm/shared";

export const BOT_BURST_WINDOW_MS = 5000;

export type ClickCheck = {
  clickAt: Date;
  sentAt: Date;
  /** Earlier clicks on the same e-mail. */
  recentClicks: Array<{ url: string; at: Date }>;
  /** URL of this click; with it, 2+ different URLs within 5 s of this click mean a scanner. */
  url?: string;
};

/**
 * Link scanners click right after delivery and open every link at once. A click is likely a bot
 * when it comes sooner than botClickMinSeconds after the send, or when 2+ different URLs of the
 * same e-mail were clicked within 5 s.
 */
export function isLikelyBotClick(c: ClickCheck, s: Pick<Settings, "botClickMinSeconds">): boolean {
  const at = c.clickAt.getTime();
  if (at - c.sentAt.getTime() < s.botClickMinSeconds * 1000) return true;
  const urls = new Set<string>();
  if (c.url !== undefined) urls.add(c.url);
  for (const r of c.recentClicks) {
    if (Math.abs(at - r.at.getTime()) <= BOT_BURST_WINDOW_MS) urls.add(r.url);
  }
  return urls.size >= 2;
}
