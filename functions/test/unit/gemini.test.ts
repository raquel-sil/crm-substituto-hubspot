import { logger } from "firebase-functions/v2";
import { describe, expect, it, vi } from "vitest";
import { createReplyClassifier } from "../../src/integrations/gemini";

const NOW = new Date("2026-12-10T15:00:00Z");

describe("createReplyClassifier", () => {
  it("uses the São Paulo calendar day, not UTC, for today's date", async () => {
    const generate = vi.fn(async (_p: string, _s: object) => '{"category":"real","returnDate":null}');
    await createReplyClassifier(generate).classify({ text: "x", now: new Date("2026-12-11T01:00:00Z") });
    expect(generate.mock.calls[0][0]).toContain("2026-12-10");
  });

  it("times out a hung model call and answers incerta", async () => {
    const hung = () => new Promise<string>(() => {});
    const r = await createReplyClassifier(hung, { timeoutMs: 20 }).classify({ text: "x", now: NOW });
    expect(r).toEqual({ category: "incerta", returnDate: null });
  });

  it("passes through the model's JSON and sends text and subject in the prompt", async () => {
    const generate = vi.fn(async (_prompt: string, _schema: object) => '{"category":"ausencia","returnDate":"2027-01-12"}');
    const r = await createReplyClassifier(generate).classify({ text: "Estou de férias até 12/01", subject: "Re: Oi", now: NOW });
    expect(r).toEqual({ category: "ausencia", returnDate: "2027-01-12" });
    const [prompt, schema] = generate.mock.calls[0] as unknown as [string, { properties: Record<string, unknown> }];
    expect(prompt).toContain("Estou de férias até 12/01");
    expect(prompt).toContain("Re: Oi");
    expect(prompt).toContain("2026-12-10"); // today in America/Sao_Paulo (15:00Z)
    expect(prompt).toContain("quinta-feira");
    expect(Object.keys(schema.properties)).toEqual(["category", "returnDate"]);
  });

  it("falls back to incerta on non-JSON, unknown category or model error", async () => {
    const fallback = { category: "incerta", returnDate: null };
    const gens: Array<() => Promise<string>> = [
      async () => "não sei",
      async () => '{"category":"banana","returnDate":null}',
      async () => {
        throw new Error("boom");
      },
    ];
    for (const gen of gens) {
      expect(await createReplyClassifier(gen).classify({ text: "x", subject: null })).toEqual(fallback);
    }
  });

  it("drops a malformed returnDate", async () => {
    const r = await createReplyClassifier(async () => '{"category":"ausencia","returnDate":"12/01"}').classify({ text: "x" });
    expect(r).toEqual({ category: "ausencia", returnDate: null });
  });

  it("logs a warn with the error message (never the reply text) when the model call fails", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const r = await createReplyClassifier(async () => {
      throw new Error("model gemini-x: 404 not found");
    }).classify({ text: "segredo do lead", now: NOW });
    expect(r).toEqual({ category: "incerta", returnDate: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain("gemini-x: 404");
    expect(JSON.stringify(warn.mock.calls[0])).not.toContain("segredo do lead");
    warn.mockRestore();
  });
});
