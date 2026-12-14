import test from "node:test";
import assert from "node:assert/strict";
import { feeEstimateSol, summarizeExits, leaderInPool } from "./scout_report.mjs";

test("fee estimate: pool fees per minute x our TVL share, only while in range, gaps capped at 10 min", () => {
  const r = { lower: 0, upper: 0 };
  const obs = [
    { t: 0, active: 0, range: r, fees: { "30m": 300 }, tvl: 10_000 },
    { t: 120, active: 0, range: r, fees: { "30m": 300 }, tvl: 10_000 }, // 2 min in range
    { t: 240, active: 5, range: r, fees: { "30m": 300 }, tvl: 10_000 }, // out of range
    { t: 3840, active: 0, range: r, fees: { "30m": 300 }, tvl: 10_000 }, // 1 h gap -> 10 min
  ];
  // share = 0.1 SOL x 200 $ / 10,000 $ = 0.002; 10 $/min of pool fees -> 0.02 $/min ours
  const sol = feeEstimateSol(obs, 200);
  assert.ok(Math.abs(sol - (0.02 * 12) / 200) < 1e-12);
});

test("summary: inventory result minus costs plus the fee estimate", () => {
  const s = summarizeExits([{ id: "v1", pool: "P", reason: "max_hold", heldMin: 360, moves: 4, valueLamports: 95_000_000, costsLamports: 1_124_000, inRangePct: 50 }], new Map(), 200);
  assert.equal(s.closed, 1);
  assert.equal(s.invSol, -0.005);
  assert.equal(s.netEstSol, +(-0.005 - 0.001124).toFixed(5));
  assert.equal(s.winners, 0);
});

test("v1x exits: inventory and return measured against each position's own lot", () => {
  const s = summarizeExits([
    { id: "s1", pool: "P", reason: "max_hold", heldMin: 60, moves: 0, lotLamports: 300_000_000, valueLamports: 330_000_000, costsLamports: 0, inRangePct: 0 },
    { id: "s2", pool: "Q", reason: "max_hold", heldMin: 60, moves: 0, valueLamports: 90_000_000, costsLamports: 0, inRangePct: 0 },
  ], new Map(), 200);
  assert.equal(s.invSol, 0.02); // +0.03 on 3 lots, −0.01 on the default 1 lot
  assert.equal(s.lotSol, 0.4);
  assert.equal(s.netEstPctPerSolCommitted, 5);
});

test("bin-level fee: only positions metered from their open; book + real fee, and the twin alone", () => {
  const base = { reason: "max_hold", heldMin: 60, moves: 1, valueLamports: 98_000_000, costsLamports: 1_000_000, inRangePct: 80, t: 10_000 };
  const s = summarizeExits([
    { ...base, id: "a", pool: "P", binFeeReads: 700, binFeePartial: false, binFeeLamports: 5_000_000, binValueLamports: 104_000_000 },
    { ...base, id: "b", pool: "Q", binFeeReads: 300, binFeePartial: true, binFeeLamports: 9_000_000, binValueLamports: 120_000_000 }, // restart: left out
    { ...base, id: "c", pool: "R" }, // no meter
  ], new Map(), 200);
  assert.equal(s.closed, 3);
  assert.equal(s.metered, 1);
  assert.equal(s.binFeeSol, 0.005);
  assert.equal(s.binNetSol, +(-0.002 - 0.001 + 0.005).toFixed(5)); // inventory −0.002, cost 0.001, fee 0.005
  assert.equal(s.twinNetSol, +(0.104 - 0.1 - 0.001).toFixed(5));
  assert.equal(s.binNetPctPerSolCommitted, 2);
  assert.equal(s.binWinners, 1);
});

test("leader overlap: leader opened in the pool 60 min before to 10 min after our open", () => {
  const byPool = new Map([["P", [10_000]], ["Q", [1_000]]]);
  assert.equal(leaderInPool(byPool, "P", 10_500), true); // leader 500 s earlier
  assert.equal(leaderInPool(byPool, "P", 9_500), true); // leader 500 s later
  assert.equal(leaderInPool(byPool, "P", 9_000), false); // 1000 s later: not ours to count
  assert.equal(leaderInPool(byPool, "Q", 10_000), false); // 2.5 h earlier
  assert.equal(leaderInPool(byPool, "Z", 10_000), false);
  const base = { reason: "max_hold", heldMin: 10, moves: 0, valueLamports: 100_000_000, costsLamports: 0, inRangePct: 0, t: 11_100 }; // opened at 10,500
  const s = summarizeExits([{ ...base, id: "a", pool: "P" }, { ...base, id: "b", pool: "Q" }, { ...base, id: "c", pool: "Z" }], new Map(), 200, byPool);
  assert.equal(s.byLeader.inLeaderPool.closed, 1);
  assert.equal(s.byLeader.scoutOnly.closed, 2);
});
