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

describe("scout v1 (v0 without the 30-min volume and age minimums)", () => {
  it("accepts low-volume and brand-new pools v0 rejects; TVL and the other rules stay; volume must still be known", async () => {
    const { SCOUT_RULES_V1 } = await import("../src/scout.js");
    const pools = [
      pool("lowvol", { v: { "30m": 100 } }),
      pool("young", { c: NOW - 10 * 60_000 }),
      pool("tinytvl", { tvl: 500 }),
      pool("novol", { v: {} }),
      pool("nocreated", { c: undefined }),
    ];
    const v0 = Object.fromEntries(rankUniverse(pools, NOW, ctx()).map((x) => [x.pool, x]));
    const v1 = Object.fromEntries(rankUniverse(pools, NOW, ctx(), SCOUT_RULES_V1).map((x) => [x.pool, x]));
    expect([v0.lowvol.eligible, v0.young.eligible]).toEqual([false, false]);
    expect([v1.lowvol.eligible, v1.young.eligible, v1.nocreated.eligible]).toEqual([true, true, true]);
    expect(v1.tinytvl.reasons).toEqual(["tvl_low"]);
    expect(v1.novol.reasons).toEqual(["volume_low"]); // still a ranking input
  });

  it("each variant writes its own decision record with where the leader's pools rank; only one writes the full table", async () => {
    const { ScoutBook } = await import("../src/scoutBook.js");
    const { scoutDecision } = await import("../src/scoutLoop.js");
    const { SCOUT_RULES_V1 } = await import("../src/scout.js");
    const out: Array<[string, any]> = [];
    const universe = [pool("big", { v: { "30m": 90_000 } }), pool("leader", { v: { "30m": 200 } })];
    const run = (rules: any, kind: string, writeUniverse: boolean) =>
      scoutDecision({ book: new ScoutBook(() => {}, 3, kind === "scout" ? "v" : "w"), universe, nowMs: NOW, activeOf: async () => 0, write: (k, o) => out.push([k, o]), leaderPools: () => ["leader"], rules, kind, writeUniverse });
    await run(undefined, "scout", true);
    await run(SCOUT_RULES_V1, "scout-v1", false);
    expect(out.filter(([k]) => k === "scout-universe")).toHaveLength(1);
    const dec = (k: string) => out.find(([kk, o]) => kk === k && o.kind === "decision")![1];
    expect(dec("scout").leaderRanks).toEqual([{ pool: "leader", eligible: false, rank: null, reasons: ["volume_low"] }]);
    expect(dec("scout-v1").leaderRanks[0]).toMatchObject({ pool: "leader", eligible: true, rank: 2 });
    expect(dec("scout-v1").chosen.map((c: any) => c.pool)).toEqual(["big", "leader"]);
  });
});

describe("scout v2 (v1 without the re-entry block)", () => {
  it("a pool left 5 min ago is eligible again in v2, blocked in v1; everything else as v1", async () => {
    const { SCOUT_RULES_V1, SCOUT_RULES_V2 } = await import("../src/scout.js");
    const pools = [pool("left", {}), pool("tinytvl", { tvl: 500 })];
    const c = { held: new Set<string>(), lastExitMs: new Map([["left", NOW - 5 * 60_000]]) };
    const v1 = Object.fromEntries(rankUniverse(pools, NOW, c, SCOUT_RULES_V1).map((x) => [x.pool, x]));
    const v2 = Object.fromEntries(rankUniverse(pools, NOW, c, SCOUT_RULES_V2).map((x) => [x.pool, x]));
    expect(v1.left.reasons).toEqual(["reentry_cooldown"]);
    expect(v2.left.eligible).toBe(true);
    expect(v2.tinytvl.reasons).toEqual(["tvl_low"]);
  });
});

describe("scout v1x (v1 picks, 2–3 lots on the top scores)", () => {
  it("lot multiple by score; v0/v1 always 1", async () => {
    const { SCOUT_RULES_V1, SCOUT_RULES_V1X, lotMultiplier } = await import("../src/scout.js");
    expect([0.99, 0.98, 0.97, 0.95, 0.949, undefined].map((s) => lotMultiplier(SCOUT_RULES_V1X, s))).toEqual([3, 3, 2, 2, 1, 1]);
    expect(lotMultiplier(SCOUT_RULES_V1, 1)).toBe(1);
    const { lotMult, ...rest } = SCOUT_RULES_V1X;
    expect(rest).toEqual(SCOUT_RULES_V1); // selection identical to v1
    expect(lotMult).toBeDefined();
  });

  it("opens the bigger lot as virtual SOL and records it on open, decision and exit", async () => {
    const { ScoutBook, SCOUT_LOT_LAMPORTS } = await import("../src/scoutBook.js");
    const { scoutDecision } = await import("../src/scoutLoop.js");
    const { SCOUT_RULES_V1X } = await import("../src/scout.js");
    const ev: any[] = [];
    const book = new ScoutBook((e) => ev.push(e), 3, "s");
    const out: Array<[string, any]> = [];
    // three pools: scores 1, 0.5, 0 (percentiles on fee/TVL and volume)
    const universe = [
      pool("hot", { v: { "30m": 90_000 }, ftr: { "30m": 0.05 } }),
      pool("mid", { v: { "30m": 50_000 }, ftr: { "30m": 0.03 } }),
      pool("cold", { v: { "30m": 10_000 }, ftr: { "30m": 0.01 } }),
    ];
    await scoutDecision({ book, universe, nowMs: NOW, activeOf: async () => 0, write: (k, o) => out.push([k, o]), rules: SCOUT_RULES_V1X, kind: "scout-v1x", writeUniverse: false });
    const dec = out.find(([, o]) => o.kind === "decision")![1];
    expect(dec.chosen.map((c: any) => [c.pool, c.lotMult])).toEqual([["hot", 3], ["mid", 1], ["cold", 1]]);
    const hot = book.open.get("hot")!;
    expect(hot.y).toBe(3 * SCOUT_LOT_LAMPORTS);
    expect(hot.entry.lotLamports).toBe(3 * SCOUT_LOT_LAMPORTS);
    book.exit(hot, Math.floor(NOW / 1000) + 600, "test");
    book.exit(book.open.get("mid")!, Math.floor(NOW / 1000) + 600, "test");
    const exits = ev.filter((e) => e.kind === "exit");
    expect(exits.map((e) => [e.pool, e.lotLamports, e.valueLamports])).toEqual([["hot", 3 * SCOUT_LOT_LAMPORTS, 3 * SCOUT_LOT_LAMPORTS], ["mid", SCOUT_LOT_LAMPORTS, SCOUT_LOT_LAMPORTS]]);
  });

  it("v1 records carry no lot fields (forward-test records unchanged)", async () => {
    const { ScoutBook } = await import("../src/scoutBook.js");
    const { scoutDecision } = await import("../src/scoutLoop.js");
    const { SCOUT_RULES_V1 } = await import("../src/scout.js");
    const out: Array<[string, any]> = [];
    const ev: any[] = [];
    await scoutDecision({ book: new ScoutBook((e) => ev.push(e), 3, "w"), universe: [pool("a")], nowMs: NOW, activeOf: async () => 0, write: (k, o) => out.push([k, o]), rules: SCOUT_RULES_V1, kind: "scout-v1", writeUniverse: false });
    expect(out.find(([, o]) => o.kind === "decision")![1].chosen[0].lotMult).toBeUndefined();
    expect(ev[0].p.entry.lotLamports).toBeUndefined();
  });
});
