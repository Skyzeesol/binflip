import test from "node:test";
import assert from "node:assert/strict";
import { trigger, benefit, evaluate } from "./exit_study.mjs";

const T0 = 1_000_000;
const pos = (pts) => ({ t0: T0, path: pts.map(([min, pnl, fee, tok]) => [T0 + min * 60, pnl, fee, tok, 0]) });

test("H7 fires at the first point d below the peak (not before the minimum age, never at the close itself)", () => {
  const p = pos([[0, 0, 0, 0], [5, 4, 1, 0], [20, 3, 2, 0], [30, -2, 2, 100], [60, 6, 4, 0]]);
  const tr = trigger("H7", { d: 5 }, p);
  assert.equal(tr.i, 3); // 4 → −2 is 6 points down; 20 min point is only 1 down
  // exit at −2 with all in token (1 % cost on 98 % of capital) vs hold to +6
  assert.ok(Math.abs(benefit(tr, p) - (-2 - 0.98 - 6)) < 1e-9);
  assert.equal(trigger("H7", { d: 20 }, p), null);
});

test("H5 fires when the last W minutes earned fees below r × the average rate since the open", () => {
  const p = pos([[0, 0, 0, 0], [30, 1, 3, 0], [60, 1, 3.1, 0], [90, 0, 3.1, 0]]);
  const tr = trigger("H5", { r: 0.5, W: 30 }, p);
  assert.equal(tr.i, 2); // 30–60 min: 0.1 %/0.5 h = 0.2 %/h vs average 3.1 %/1 h
});

test("H6 fires after D minutes in token; a return to SOL resets the clock", () => {
  const p = pos([[0, 0, 0, 0], [15, -1, 0, 100], [25, -1, 0, 0], [30, -1, 0, 100], [70, -3, 0, 100], [80, 0, 0, 0]]);
  assert.equal(trigger("H6", { s: 80, D: 30 }, p).i, 4);
});

test("evaluate: untriggered positions count as zero benefit in the per-position total", () => {
  const a = pos([[0, 0, 0, 0], [20, 5, 1, 0], [30, -1, 1, 0], [60, -10, 1, 0]]); // exit −1 vs hold −10 → +9
  const b = pos([[0, 0, 0, 0], [20, 1, 1, 0], [60, 2, 2, 0]]); // never 5 down
  const e = evaluate("H7", { d: 5 }, [a, b]);
  assert.equal(e.triggered, 1);
  assert.equal(e.totalBenefitPerPosition, 4.5);
  assert.equal(e.exitBetterPct, 100);
});
