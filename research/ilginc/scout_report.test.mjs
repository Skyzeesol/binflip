import test from "node:test";
import assert from "node:assert/strict";
import { feeEstimateSol, summarizeExits } from "./scout_report.mjs";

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
