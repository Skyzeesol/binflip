import test from "node:test";
import assert from "node:assert/strict";
import { outgoing, engineScore } from "./rotation_watch.mjs";

const xfer = (source, destination, sol) => ({ program: "system", parsed: { type: "transfer", info: { source, destination, lamports: Math.round(sol * 1e9) } } });
const tx = (t, ...ixs) => ({ blockTime: t, transaction: { message: { instructions: ixs } } });

test("outgoing: only the pass-through's own SOL transfers above the dust floor, summed per destination", () => {
  const P = "PASS";
  const m = outgoing([
    tx(100, xfer(P, "NEW", 8.5), xfer("OTHER", "NEW", 50)), // someone else's transfer is ignored
    tx(200, xfer(P, "NEW", 7.5)),
    tx(300, xfer(P, "DUST", 0.000001), xfer("BOT", P, 9)), // dust and incoming are ignored
    tx(400, { program: "spl-token", parsed: { type: "transfer", info: { source: P, destination: "X", amount: "5" } } }),
  ], P);
  assert.deepEqual([...m.keys()], ["NEW"]);
  assert.deepEqual(m.get("NEW"), { n: 2, sol: 16, first: 100, last: 200 });
});

test("engineScore: the engine's rules are recognised; a plain LP wallet is not", () => {
  const open = (binStep, width) => ({ kind: "open", binStep, width });
  // a move 2 bins below a 5-bin range (bin step 20) to a new SOL-side range 1 bin above the active bin
  const move = (binStep, width, out = 2, gap = 1) => {
    const old = { lower: 100, upper: 100 + width - 1 }, active = old.lower - out;
    return { kind: "rebalance", binStep, active, old, next: { lower: active + gap, upper: active + gap + width - 1, side: "token" } };
  };
  const engine = [open(20, 5), open(1, 70), open(100, 1), ...Array.from({ length: 7 }, () => move(20, 5)), move(20, 5, 3), move(20, 5, 1)];
  const s = engineScore(engine);
  assert.equal(s.opens, 3);
  assert.equal(s.moves, 9);
  assert.equal(s.openWidthPct, 100); // bin step 1 → rule 100, opened at the 70-bin limit
  assert.equal(s.moveWidthPct, 100);
  assert.equal(s.gap1Pct, 100);
  assert.equal(s.trigger2Pct, 78);
  assert.equal(s.engineLike, true);

  // wide ranges (e.g. 69 bins on bin step 100) and a gap of 0: an ordinary LP, not the engine
  const lp = [open(100, 69), open(100, 69), ...Array.from({ length: 10 }, () => move(100, 69, 5, 0))];
  assert.equal(engineScore(lp).engineLike, false);
  // too little activity to tell
  assert.equal(engineScore([open(20, 5), move(20, 5)]).engineLike, false);
});
