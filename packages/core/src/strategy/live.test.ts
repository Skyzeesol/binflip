import { describe, expect, it } from "vitest";
import { decide } from "./manage.js";
import { closedPnlLamports, feesTakenOutLamports, pnlBasis } from "./live.js";
import { distribute } from "./bins.js";

describe("live PnL counts fees taken out of the position", () => {
  it("claimed-and-sold fees count, compounded ones are not counted twice", () => {
    expect(feesTakenOutLamports({ claimedFeeSol: "0.02", compoundedFeeSol: "0" })).toBe(20_000_000);
    expect(feesTakenOutLamports({ claimedFeeSol: "0.05", compoundedFeeSol: "0.03" })).toBe(20_000_000);
    expect(feesTakenOutLamports({ claimedFeeSol: null, compoundedFeeSol: null })).toBe(0);
    // a leader's 50% partial remove took 0.25 SOL out: not a loss
    expect(feesTakenOutLamports({ claimedFeeSol: "0", compoundedFeeSol: "0", withdrawnSol: "0.25" })).toBe(250_000_000);
  });
  it("Telegram case: 0.5 in, 0.5459 value + 0.02 claimed → TP 10% fires (it didn't without the claimed fees)", () => {
    const bins = distribute(545_900_000, -60, -1, "bid_ask", "y", 0);
    const base = { bins, activeId: 0, binStep: 100, depositedY: 500_000_000, peakY: 545_900_000, entryActiveId: 0, lastFlipActiveId: null, lowerBinId: -60, upperBinId: -1 };
    const exits = { takeProfitBps: 1000, stopLossBps: 2500, trailingStopBps: null };
    expect(decide({ ...base, claimedFeesY: 0 }, "staged_flip", exits).do).toBe("hold");
    expect(decide({ ...base, claimedFeesY: feesTakenOutLamports({ claimedFeeSol: "0.02", compoundedFeeSol: "0" }) }, "staged_flip", exits)).toMatchObject({ do: "close", reason: "take_profit" });
  });
});

describe("PnL basis for TP/SL", () => {
  const row = { pool: "p", ourPosition: "x", depositedSol: 1_000_000_000n, peakValue: null, entryActiveBinId: 0, lastFlipBinId: null, claimedFeeSol: "0.01", compoundedFeeSol: "0", withdrawnSol: "0.5" };
  it("measured withdrawals: deposit + taken out from our records", () => {
    expect(pnlBasis(row, null)).toEqual({ deposited: 1e9, takenOut: Math.round(0.51 * 1e9) });
  });
  it("an unmeasured withdrawal is unknown: no TP/SL (a 50% copy remove is not a −50% loss)", () => {
    expect(pnlBasis({ ...row, withdrawnSol: null }, null)).toBeNull();
  });
  it("…unless the chain ledger covers it, synced after the last action", () => {
    const ledger = { in: 1.2e9, out: 0.6e9, fee: 0.02e9, at: 2_000 };
    expect(pnlBasis({ ...row, withdrawnSol: null, ledger }, new Date(1_000))).toEqual({ deposited: 1.2e9, takenOut: 0.62e9 });
    expect(pnlBasis({ ...row, withdrawnSol: null, ledger }, new Date(3_000))).toBeNull();
  });
});

describe("closedPnlLamports (fund protection)", () => {
  const closedAt = new Date("2026-12-15T00:00:00Z");
  const base = { closedAt, depositedSol: 1_000_000_000n, currentValueSol: "0.5", withdrawnSol: "0.5", claimedFeeSol: "0.03", compoundedFeeSol: "0.01", ledger: null };
  it("counts what partial removes and claimed fees took out (a 50% leader remove is not a 50% loss)", () => {
    expect(closedPnlLamports(base)).toBe(20_000_000n);
  });
  it("unknown withdrawn → unknown, never a loss", () => {
    expect(closedPnlLamports({ ...base, withdrawnSol: null })).toBeNull();
  });
  it("uses the chain ledger once it is synced after the close", () => {
    const ledger = { in: 1e9, out: 1.1e9, fee: 0.02e9, at: closedAt.getTime() + 60_000 };
    expect(closedPnlLamports({ ...base, ledger })).toBe(120_000_000n);
    expect(closedPnlLamports({ ...base, ledger: { ...ledger, at: closedAt.getTime() - 1 } })).toBe(20_000_000n);
  });
});
