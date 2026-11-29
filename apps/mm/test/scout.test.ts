import { describe, expect, it } from "vitest";
import { WSOL, rankUniverse, rejectionSummary, type UniversePool } from "../src/scout.js";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const pool = (a: string, o: Partial<UniversePool> = {}): UniversePool => ({
  a, n: a, x: "X" + a, y: WSOL, bs: 100, tvl: 50_000, c: NOW - 48 * 3.6e6, v: { "30m": 20_000 }, ftr: { "30m": 0.01 }, ...o,
});
const ctx = () => ({ held: new Set<string>(), lastExitMs: new Map<string, number>() });

describe("scout ranking (v0 rules)", () => {
  it("every rejected pool carries its reasons", () => {
    const c = rankUniverse([
      pool("ok"),
      pool("usdc", { y: "USDC" }),
      pool("bs1", { bs: 1 }),
      pool("tiny", { tvl: 500, v: { "30m": 100 } }),
      pool("new", { c: NOW - 10 * 60_000 }),
    ], NOW, ctx());
    const by = Object.fromEntries(c.map((x) => [x.pool, x]));
    expect(by.ok.eligible).toBe(true);
    expect(by.usdc.reasons).toEqual(["sol_not_y"]);
    expect(by.bs1.reasons).toEqual(["bin_step_1"]);
    expect(by.tiny.reasons).toEqual(["tvl_low", "volume_low"]);
    expect(by.new.reasons).toEqual(["too_new"]);
    expect(rejectionSummary(c)).toMatchObject({ sol_not_y: 1, bin_step_1: 1, tvl_low: 1, volume_low: 1, too_new: 1 });
  });

  it("ranks by fee/TVL and volume percentiles among eligible pools", () => {
    const c = rankUniverse([
      pool("lowfee", { ftr: { "30m": 0.001 }, v: { "30m": 50_000 } }),
      pool("best", { ftr: { "30m": 0.05 }, v: { "30m": 60_000 } }),
      pool("mid", { ftr: { "30m": 0.02 }, v: { "30m": 10_000 } }),
    ], NOW, ctx());
    expect(c.filter((x) => x.eligible).map((x) => x.pool)).toEqual(["best", "mid", "lowfee"]);
    expect(c[0]!.rank).toBe(1);
    expect(c[0]!.score).toBe(1);
  });

  it("held pools and pools left within the cooldown are not candidates", () => {
    const x = ctx();
    x.held.add("held");
    x.lastExitMs.set("left", NOW - 10 * 60_000);
    x.lastExitMs.set("longago", NOW - 60 * 60_000);
    const c = rankUniverse([pool("held"), pool("left"), pool("longago")], NOW, x);
    const by = Object.fromEntries(c.map((y) => [y.pool, y]));
    expect(by.held.reasons).toEqual(["already_held"]);
    expect(by.left.reasons).toEqual(["reentry_cooldown"]);
    expect(by.longago.eligible).toBe(true);
  });
});

describe("scout decision record", () => {
  it("writes the full candidate table (every pool, eligible or not) next to the decision", async () => {
    const { ScoutBook } = await import("../src/scoutBook.js");
    const { scoutDecision } = await import("../src/scoutLoop.js");
    const out: Array<[string, any]> = [];
    const pools = [pool("ok"), pool("usdc", { y: "USDC" }), ...Array.from({ length: 20 }, (_, i) => pool(`p${i}`))];
    await scoutDecision({ book: new ScoutBook(() => {}), universe: pools, nowMs: NOW, activeOf: async () => 0, write: (k, o) => out.push([k, o]) });
    const uni = out.find(([k]) => k === "scout-universe")![1];
    expect(uni.rows).toHaveLength(22);
    const col = (r: unknown[], c: string) => r[uni.cols.indexOf(c)];
    const usdc = uni.rows.find((r: unknown[]) => col(r, "pool") === "usdc");
    expect(col(usdc, "eligible")).toBe(0);
    expect(col(usdc, "reasons")).toEqual(["sol_not_y"]);
    expect(col(usdc, "feeTvl")).toEqual({ "30m": 0.01 });
    const dec = out.find(([k, o]) => k === "scout" && o.kind === "decision")![1];
    expect(dec.top).toHaveLength(15);
    const { sig4 } = await import("../src/scoutLoop.js");
    expect(sig4({ a: 1.23456789, b: [93720.3931, 7], c: null })).toEqual({ a: 1.235, b: [93720, 7], c: null });
  });
});
