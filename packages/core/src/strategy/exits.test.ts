import { describe, expect, it } from "vitest";
import { applyMove, distribute } from "./bins.js";
import { compoundCostLamports, shouldCompound } from "./compound.js";
import {
  advanceExitState,
  askAbove,
  askPlacement,
  flipParamsFrom,
  MAX_ASK_BINS,
  SELL_STYLES,
  decide,
  DEFAULT_FLIP,
  EMPTY_EXIT_STATE,
  exitStateFrom,
  type ExitRules,
  type ExitState,
  type ManagedPosition,
} from "./manage.js";
import { autoReopenFrom, reopenJob } from "./reopen.js";

const SOL = 1e9;

/** 1 SOL bid-ask below price over 69 bins (bin step 100), valued at 1 SOL now. */
function pos(active = 0, sol = SOL): ManagedPosition {
  const lower = active - 68;
  return {
    bins: distribute(sol, lower, active, "bid_ask", "y", active),
    activeId: active,
    binStep: 100,
    depositedY: sol,
    claimedFeesY: 0,
    peakY: sol,
    entryActiveId: active,
    lastFlipActiveId: null,
    lowerBinId: lower,
    upperBinId: active,
  };
}

/** The same position, with the deposit set so that PnL reads `pct` %. */
function atPnl(pct: number, base = pos()): ManagedPosition {
  return { ...base, depositedY: SOL / (1 + pct / 100) };
}

const BOUNCE: ExitRules = { takeProfitBps: null, stopLossBps: 1000, trailingStopBps: null, slBounceBps: 300, hardStopBps: 3000 };

/** Feed a series of PnL readings through the manager's loop; returns every decision. */
function run(pnls: number[], rules: ExitRules, start: ExitState = EMPTY_EXIT_STATE) {
  let st = start;
  return pnls.map((p) => {
    const s = atPnl(p);
    const pnlBps = Math.round((SOL / s.depositedY - 1) * 10_000);
    st = advanceExitState(st, { pnlBps, activeId: s.activeId, upperBinId: s.upperBinId, now: 0 }, rules);
    return { d: decide({ ...s, exit: st, now: 0 }, "mirror", rules), st };
  });
}

describe("stop after bounce", () => {
  it("reaching the stop loss arms it instead of closing; it fires once PnL climbs 3 points off the low", () => {
    const out = run([-5, -11, -12, -20, -25, -18, -16], BOUNCE);
    expect(out.map((o) => o.d.do)).toEqual(["hold", "hold", "hold", "hold", "hold", "hold", "close"]);
    // Armed only on the second read below −10%; the low trails the confirmed (higher of two) reads.
    expect(out[1]!.st.armedLowBps).toBeNull();
    expect(out[2]!.st.armedLowBps).toBe(-1100);
    expect(out[4]!.st.armedLowBps).toBe(-2000);
    const last = out[6]!.d;
    expect(last.do === "close" && last.reason).toBe("stop_loss_bounce");
  });

  it("one bad read neither arms the stop nor drags its low down", () => {
    // (No hard stop here: a single −60% read would trip it; the manager's two-read confirmation catches that one.)
    expect(run([-5, -60, -5, -4], { ...BOUNCE, hardStopBps: null }).every((o) => o.st.armedLowBps === null && o.d.do === "hold")).toBe(true);
    const armed = run([-12, -12, -40, -12], BOUNCE);
    expect(armed.map((o) => o.st.armedLowBps)).toEqual([null, -1200, -1200, -1200]);
    // −12 is not 3 points off a −12 low: still waiting (a fake −40 low would have closed it here).
    expect(armed[3]!.d.do).toBe("hold");
  });

  it("the hard stop closes at once, bounce or not", () => {
    const out = run([-5, -31], BOUNCE);
    expect(out[1]!.d).toMatchObject({ do: "close", reason: "hard_stop" });
  });

  it("without a bounce value the stop loss closes right away, as before", () => {
    const plain: ExitRules = { takeProfitBps: null, stopLossBps: 1000, trailingStopBps: null };
    expect(run([-11], plain)[0]!.d).toMatchObject({ do: "close", reason: "stop_loss" });
  });

  it("turning the bounce off disarms it; bad stored state is ignored", () => {
    const off: ExitRules = { ...BOUNCE, slBounceBps: null };
    const st = advanceExitState({ armedLowBps: -2000, lastPnlBps: -2000, oorAboveSince: null }, { pnlBps: -500, activeId: 0, upperBinId: 0, now: 0 }, off);
    expect(st.armedLowBps).toBeNull();
    expect(exitStateFrom({ armedLowBps: "x", oorAboveSince: 5 })).toEqual({ armedLowBps: null, lastPnlBps: null, oorAboveSince: 5 });
  });
});

describe("out of range above", () => {
  const rules: ExitRules = { takeProfitBps: null, stopLossBps: null, trailingStopBps: null, oorAboveMinutes: 30 };
  const above = (s: ManagedPosition): ManagedPosition => ({ ...s, bins: applyMove(s.bins, s.activeId, s.activeId + 5, s.binStep), activeId: s.activeId + 5 });
  const step = (st: ExitState, s: ManagedPosition, min: number) => {
    const now = min * 60_000;
    const next = advanceExitState(st, { pnlBps: 0, activeId: s.activeId, upperBinId: s.upperBinId, now }, rules);
    return { st: next, d: decide({ ...s, exit: next, now }, "mirror", rules) };
  };

  it("closes after the timer above the range; the timer resets when the price comes back", () => {
    const up = above(pos());
    let r = step(EMPTY_EXIT_STATE, up, 0);
    expect(r.st.oorAboveSince).toBe(0);
    r = step(r.st, up, 29);
    expect(r.d.do).toBe("hold");
    const back = step(r.st, pos(), 29.5);
    expect(back.st.oorAboveSince).toBeNull();
    r = step(back.st, up, 40);
    expect(r.d.do).toBe("hold"); // counted again from minute 40
    r = step(r.st, up, 70);
    expect(r.d).toMatchObject({ do: "close", reason: "out_of_range_above" });
  });

  it("never fires inside the range, or when off", () => {
    expect(step(EMPTY_EXIT_STATE, pos(), 999).d.do).toBe("hold");
    const off = advanceExitState(EMPTY_EXIT_STATE, { pnlBps: 0, activeId: 5, upperBinId: 0, now: 0 }, rules);
    expect(decide({ ...above(pos()), exit: off, now: 999 * 60_000 }, "mirror", { takeProfitBps: null, stopLossBps: null, trailingStopBps: null }).do).toBe("hold");
  });
});

describe("smallest flip", () => {
  const dropped = (sol: number) => {
    const s = pos(0, sol);
    return { ...s, bins: applyMove(s.bins, 0, -15, 100), activeId: -15 };
  };

  it("a flip moving less than 0.02 SOL waits (fees would eat it)", () => {
    expect(decide(dropped(0.03 * SOL), "staged_flip", { takeProfitBps: null, stopLossBps: null, trailingStopBps: null }).do).toBe("hold");
    expect(decide(dropped(0.03 * SOL), "staged_flip", { takeProfitBps: null, stopLossBps: null, trailingStopBps: null }, { ...DEFAULT_FLIP, minFlipLamports: 0 }).do).toBe("flip");
    expect(decide(dropped(SOL), "staged_flip", { takeProfitBps: null, stopLossBps: null, trailingStopBps: null }).do).toBe("flip");
  });
});

describe("compound cost guard", () => {
  const base = { feeX: 0n, activeId: 0, binStep: 100, lastCompoundAt: null, openedAt: new Date(0), intervalMinutes: 60, minLamports: 1_000_000n, priorityMicroLamports: 50_000, now: new Date(3_600_000) };

  it("fees must be worth 10× what moving them costs; wide positions cost more", () => {
    expect(compoundCostLamports(70, 50_000)).toBe(3 * 25_000);
    expect(compoundCostLamports(348, 50_000)).toBe(5 * 3 * 25_000);
    expect(shouldCompound({ ...base, feeY: 2_000_000n, widthBins: 70 }).do).toBe("compound");
    expect(shouldCompound({ ...base, feeY: 2_000_000n, widthBins: 348 })).toMatchObject({ do: "wait", reason: "below_min" });
    expect(shouldCompound({ ...base, feeY: 4_000_000n, widthBins: 348 }).do).toBe("compound");
  });
});

describe("sell styles", () => {
  const a = { activeId: -15, withdrawFrom: -14, withdrawTo: 0, entryId: 0, rangeWidth: 69, askBins: null, thresholdBins: 11 };

  it("above price: right above the active bin, as wide as withdrawn (min 10) — the old behaviour", () => {
    expect(askPlacement("above_price", a)).toEqual({ from: -14, to: 0 });
    expect(askPlacement("above_price", { ...a, withdrawFrom: -14, withdrawTo: -12 })).toEqual({ from: -14, to: -5 });
  });

  it("ladder: one flip step above where the batch was bought", () => {
    expect(askPlacement("ladder", a)).toEqual({ from: -3, to: 11 });
  });

  it("stack to entry reaches the entry; stretch goes 25% of the range (≤ 70 bins) past it", () => {
    expect(askPlacement("stack_to_entry", { ...a, withdrawTo: -10 })).toEqual({ from: -14, to: 0 });
    expect(askPlacement("stretch_past_entry", a)).toEqual({ from: -14, to: 17 });
    expect(askPlacement("stretch_past_entry", { ...a, rangeWidth: 1000 }).to).toBe(70);
  });

  it("always strictly above the price, never wider than the cap; a later price moves it up", () => {
    for (const st of SELL_STYLES) {
      const r = askPlacement(st, { ...a, withdrawFrom: -400, withdrawTo: 0, rangeWidth: 2000 });
      expect(r.from).toBeGreaterThan(a.activeId);
      expect(r.to - r.from + 1).toBeLessThanOrEqual(MAX_ASK_BINS);
    }
    expect(askAbove({ from: -14, to: 0 }, -10)).toEqual({ from: -9, to: 5 });
    expect(askAbove({ from: -14, to: 0 }, -20)).toEqual({ from: -14, to: 0 });
  });

  it("the decision carries the style's ask; dry-run applies it", () => {
    const s = pos();
    const down = { ...s, bins: applyMove(s.bins, 0, -15, 100), activeId: -15 };
    const d = decide(down, "staged_flip", { takeProfitBps: null, stopLossBps: null, trailingStopBps: null }, { ...DEFAULT_FLIP, sellStyle: "stack_to_entry" });
    expect(d.do === "flip" && d.ask.to).toBe(0);
    expect(flipParamsFrom({ sellStyle: "ladder" }).sellStyle).toBe("ladder");
    expect(flipParamsFrom({ sellStyle: "nope" }).sellStyle).toBe("above_price");
  });
});

describe("AUTO reopen", () => {
  const job = { userId: "u", requestId: "r1", origin: "panel" as const, protocol: "dlmm" as const, pool: "P", lamports: "500000000", lowerPct: -50, upperPct: 0, strategy: "bid_ask" as const, managementMode: "staged_flip" as const, feeMode: "compound" as const, chatId: "c" };

  it("stores the open request without its id, chat or counter; off when no repeats", () => {
    const a = autoReopenFrom({ ...job, autoReopen: { left: 3, sizing: "dynamic" } })!;
    expect(a).toMatchObject({ left: 3, sizing: "dynamic" });
    expect(a.job).not.toHaveProperty("requestId");
    expect(a.job).not.toHaveProperty("chatId");
    expect(autoReopenFrom(job)).toBeNull();
    expect(autoReopenFrom({ ...job, autoReopen: { left: 0, sizing: "fixed" } })).toBeNull();
  });

  it("reopens only after TP / trailing / out of range above, one request per closed position, counting down", () => {
    const a = autoReopenFrom({ ...job, autoReopen: { left: 2, sizing: "fixed" } });
    const r = reopenJob(a, "pos1", "take_profit", 700_000_000)!;
    expect(r).toMatchObject({ requestId: "reopen_pos1", lamports: "500000000", autoReopen: { left: 1, sizing: "fixed" } });
    expect(reopenJob(a, "pos1", "stop_loss", 1)).toBeNull();
    expect(reopenJob(a, "pos1", "hard_stop", 1)).toBeNull();
    expect(reopenJob(a, "pos1", "manual", 1)).toBeNull();
    expect(reopenJob({ ...a, left: 0 }, "pos1", "take_profit", 1)).toBeNull();
    expect(reopenJob(null, "pos1", "take_profit", 1)).toBeNull();
  });

  it("dynamic sizing reopens with what the position was worth at close", () => {
    const a = autoReopenFrom({ ...job, autoReopen: { left: 1, sizing: "dynamic" } });
    expect(reopenJob(a, "p", "trailing_stop", 612_345_678.9)!.lamports).toBe("612345678");
  });
});
