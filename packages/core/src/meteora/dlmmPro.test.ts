import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WSOL_MINT } from "../constants.js";
import { decodeMeteoraTx } from "./decode.js";
import { extractActions, type LeaderAction } from "./actions.js";
import { proLeaderShares, proRemoveShares, type ProSlot } from "./dlmmProTx.js";
import { planCopy, type PlannerSettings } from "../planner.js";
import type { RawTransaction } from "./rawTx.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../test/fixtures/tx");
const OWNER = "CBRSiXuPjFTx55VDTTfBK5pp7HjHFMkzgixANzAccGWp";
const POSITION = "BW8B5FuzUtj2cCXLtpRR1EK1N3CEz1E3wd2e361FocYG";

function only(sig: string): LeaderAction {
  const tx = JSON.parse(fs.readFileSync(path.join(dir, `dlmm-pro-${sig}.json`), "utf8")) as RawTransaction;
  const acts = extractActions(decodeMeteoraTx(tx));
  expect(acts).toHaveLength(1);
  return acts[0]!;
}

// Real mainnet DLMM Pro transactions of one wallet in a SOL/CASH pool (SOL = X), 2026-12-16.
describe("DLMM Pro decoding", () => {
  it("add_liquidity → add with per-slot liquidities and both mints", () => {
    const a = only("2B3MJnRD");
    expect(a.protocol).toBe("dlmm_pro");
    expect(a.kind).toBe("add");
    expect(a.owner).toBe(OWNER);
    expect(a.position).toBe(POSITION);
    expect(a.mintX).toBe(WSOL_MINT);
    expect(a.added).toEqual({ x: 8_380_055_886n, y: 299_736_974n });
    expect(a.pro?.add).toEqual({ bitmap: 14336n, liquidities: [22692450661855n, 29073048215288n, 12940639360701n] });
  });

  it("remove_liquidity → remove of the same slots", () => {
    const a = only("4f1Y12UE");
    expect(a.kind).toBe("remove");
    expect(a.removed).toEqual({ x: 7_152_494_670n, y: 365_585_150n });
    expect(a.pro?.remove?.bitmap).toBe(14336n);
  });

  it("claim_fee → claim with amounts", () => {
    const a = only("56213pNG");
    expect(a.kind).toBe("claim");
    expect(a.fees).toEqual({ x: 1_318_342n, y: 163_842n });
  });

  it("close_position → close", () => {
    const a = only("28uk6sgV");
    expect(a.kind).toBe("close");
    expect(a.position).toBe(POSITION);
  });
});

describe("DLMM Pro remove shares", () => {
  // Slots 11, 12, 13 (bitmap 14336) as the leader has them after its remove.
  const slots = (left: bigint[]): ProSlot[] => [
    { index: 0, lower: -100, upper: 0, liquidity: 5n },
    { index: 11, lower: 0, upper: 10, liquidity: left[0]! },
    { index: 12, lower: 10, upper: 20, liquidity: left[1]! },
    { index: 13, lower: 20, upper: 30, liquidity: left[2]! },
  ];

  it("everything removed → 100% of each range", () => {
    const a = only("4f1Y12UE");
    expect(proLeaderShares(a.pro!, slots([0n, 0n, 0n]))).toEqual([
      { lower: 0, upper: 10, bps: 10_000 },
      { lower: 10, upper: 20, bps: 10_000 },
      { lower: 20, upper: 30, bps: 10_000 },
    ]);
  });

  it("half left in a range → 50% of that range only", () => {
    const r = proRemoveShares([{ lower: 0, upper: 10, liquidity: 100n }], slots([100n, 7n, 7n]));
    expect(r).toEqual([{ lower: 0, upper: 10, bps: 5_000 }]);
  });

  it("remove_liquidity_by_bps applies its bps to the selected slots (null = all)", () => {
    const pro = { ...only("4f1Y12UE").pro!, remove: null, removeBps: { bps: 2_500, bitmap: null } };
    expect(proLeaderShares(pro, slots([1n, 1n, 1n])).map((x) => x.bps)).toEqual([2_500, 2_500, 2_500, 2_500]);
  });
});

describe("DLMM Pro planning", () => {
  const settings: PlannerSettings = {
    sizing: { mode: "percent_of_leader", percentBps: 1000, fixedSol: null, maxPerAdd: null, maxPerPosition: null },
    copyDlmmStrategies: ["spot", "curve", "bid_ask", "custom"],
    copyDammV2: true,
    memeProtection: false,
    leaderPaused: false,
    followExitsWhilePaused: false,
    killSwitch: false,
    fundProtectionTripped: false,
    maxSolPerTx: 10_000_000_000n,
    dailyRoom: 100_000_000_000n,
    tokenPriceLamports: 1,
  };
  const ours = { id: "p", state: "ACTIVE", depositedSol: 1n, ratioPpm: 100_000n, fundedAt: new Date(), lowerBinId: null, upperBinId: null };

  it("off by default (beta)", () => {
    expect(planCopy(only("2B3MJnRD"), settings, ours)).toEqual({ do: "skip", kind: "add", reason: "pool_type_not_copied" });
  });

  it("on: add sized like any copy", () => {
    const p = planCopy(only("2B3MJnRD"), { ...settings, copyDlmmPro: true }, ours);
    expect(p.do).toBe("add");
  });

  it("turned off later: an open copy still follows the leader's exits", () => {
    expect(planCopy(only("28uk6sgV"), settings, ours)).toEqual({ do: "close" });
  });

  it("remove uses the per-range shares; none readable → skipped, never 100%", () => {
    const a = only("4f1Y12UE");
    expect(planCopy(a, { ...settings, copyDlmmPro: true }, ours)).toEqual({ do: "skip", kind: "remove", reason: "remove_unresolved" });
    a.pro!.removeShares = [{ lower: 0, upper: 10, bps: 5_000 }];
    expect(planCopy(a, { ...settings, copyDlmmPro: true }, ours)).toEqual({ do: "remove", bps: 5_000, proShares: [{ lower: 0, upper: 10, bps: 5_000 }] });
  });
});
