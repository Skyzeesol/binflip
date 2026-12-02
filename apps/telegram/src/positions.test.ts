import { describe, expect, it } from "vitest";
import { positionView } from "./positions.js";

describe("telegram position view", () => {
  it("matches the panel: value + fees taken out − invested; compounded fees not counted twice", () => {
    const base = { currentValueSol: "0.5459", depositedSol: 500_000_000n, unclaimedFeeSol: "0.0008", activeBinId: -540, lowerBinId: -598, upperBinId: -529, withdrawnSol: "0" };
    const v = positionView({ ...base, claimedFeeSol: "0.02", compoundedFeeSol: "0" });
    expect(v.pnl).toBeCloseTo(0.0659, 6);
    expect(v.pnlPct).toBeCloseTo(13.18, 2);
    expect(v.inRange).toBe(true);
    expect(positionView({ ...base, claimedFeeSol: "0.05", compoundedFeeSol: "0.03" }).feesOut).toBeCloseTo(0.02, 9);
    expect(positionView({ ...base, claimedFeeSol: "0", compoundedFeeSol: "0", activeBinId: -600 }).inRange).toBe(false);
  });

  it("a partial remove is not a loss; unmeasured ones make PnL unknown", () => {
    const base = { currentValueSol: "0.25", depositedSol: 500_000_000n, unclaimedFeeSol: "0", claimedFeeSol: "0", compoundedFeeSol: "0", activeBinId: 1, lowerBinId: 0, upperBinId: 2 };
    expect(positionView({ ...base, withdrawnSol: "0.26" }).pnl).toBeCloseTo(0.01, 9);
    expect(positionView({ ...base, withdrawnSol: null }).pnl).toBeNull();
  });
});
