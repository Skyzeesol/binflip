import { describe, expect, it } from "vitest";
import { bucketOf, history, positionMetrics, rangeVsPrice, summarize, accountTotals, chainSummary, copyStats } from "./portfolioMath.js";

describe("portfolio math (LP Agent definitions)", () => {
  const now = new Date("2026-11-23T12:00:00Z");

  it("PnL adds claimed fees that left the position, not compounded ones", () => {
    const m = positionMetrics({ invested: 10, value: 10.5, claimedFee: 0.4, compoundedFee: 0.1, unclaimedFee: 0.2, openedAt: new Date("2026-11-21T12:00:00Z"), closedAt: null }, now);
    expect(m.totalFee).toBeCloseTo(0.6);
    expect(m.feePct).toBeCloseTo(6);
    expect(m.pnl).toBeCloseTo(0.8); // 10.5 + (0.4 - 0.1) - 10
    expect(m.pnlPct).toBeCloseTo(8);
    expect(m.dpr).toBeCloseTo(4); // LP Agent: PnL 8% over 2 days
  });

  it("no value or no cost basis = no PnL", () => {
    expect(positionMetrics({ invested: 0, value: 1, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt: null, closedAt: null }).pnl).toBeNull();
    expect(positionMetrics({ invested: 1, value: null, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt: null, closedAt: null }).pnl).toBeNull();
    // leader removed half: 0.5 taken out, 0.52 still in → +0.02, not −0.48
    expect(positionMetrics({ invested: 1, value: 0.52, withdrawn: 0.5, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt: null, closedAt: null }).pnl).toBeCloseTo(0.02, 9);
    // a legacy position whose withdrawals were never measured: unknown, not a loss
    expect(positionMetrics({ invested: 1, value: 0.52, withdrawn: null, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt: null, closedAt: null }).pnl).toBeNull();
  });

  it("summary: win rate, EV with a negative average loss, monthly profit", () => {
    const first = new Date("2026-09-24T12:00:00Z"); // 60 days before now = 2 months
    const s = summarize(
      [
        { invested: 2, pnl: 1, firstAt: first },
        { invested: 2, pnl: 3, firstAt: first },
        { invested: 4, pnl: -2, firstAt: first },
        { invested: 4, pnl: null, firstAt: first },
      ],
      1.5,
      now,
    );
    expect(s.totalClosed).toBe(4);
    expect(s.winRate).toBeCloseTo(66.667, 2);
    expect(s.avgInvested).toBe(3);
    expect(s.totalProfit).toBe(2);
    expect(s.avgMonthlyProfit).toBeCloseTo(1);
    expect(s.expectedValue).toBeCloseTo((2 / 3) * 2 + (1 / 3) * -2);
    expect(s.feeEarned).toBe(1.5);
  });

  it("buckets: day, ISO week from Monday, month", () => {
    const d = new Date("2026-11-26T23:00:00Z"); // Thursday
    expect(bucketOf(d, "day")).toBe("2026-11-26");
    expect(bucketOf(d, "week")).toBe("2026-11-23");
    expect(bucketOf(new Date("2026-11-22T10:00:00Z"), "week")).toBe("2026-11-16"); // Sunday → previous Monday
    expect(bucketOf(d, "month")).toBe("2026-11-01");
    expect(history([{ at: d, value: 1 }, { at: new Date("2026-11-24T00:00:00Z"), value: 2 }, { at: new Date("2026-11-01T00:00:00Z"), value: -1 }], "week")).toEqual([
      { bucket: "2026-10-26", value: -1, count: 1, missing: 0 },
      { bucket: "2026-11-23", value: 3, count: 2, missing: 0 },
    ]);
  });

  it("unknown PnL is not zero: counted as missing, never summed", () => {
    const day = new Date("2026-11-26T10:00:00Z");
    // one closed at 0 SOL profit, one closed without a known value
    expect(history([{ at: day, value: 0 }, { at: day, value: null }], "day")).toEqual([{ bucket: "2026-11-26", value: 0, count: 2, missing: 1 }]);
    // only the unknown one: no number at all
    expect(history([{ at: day, value: null }], "day")).toEqual([{ bucket: "2026-11-26", value: null, count: 1, missing: 1 }]);
  });

  it("range vs price", () => {
    const r = rangeVsPrice(-68, 0, 0, 100)!;
    expect(r.inRange).toBe(true);
    expect(r.bins).toBe(69);
    expect(r.lowerPct).toBeCloseTo((Math.pow(1.01, -68) - 1) * 100);
    expect(r.upperPct).toBeCloseTo(1);
    expect(rangeVsPrice(-68, -10, 0, 100)!.inRange).toBe(false);
    expect(rangeVsPrice(null, 0, 0, 100)).toBeNull();
  });
});

describe("account totals", () => {
  it("dry-run positions never count towards the live net worth", () => {
    const t = accountTotals({ sol: 2, tokensValue: 0, positions: [{ value: 3, dryRun: true }] });
    expect(t).toMatchObject({ netWorth: 2, positionsValue: 0, dryRunValue: 3, complete: true });
    const t2 = accountTotals({ sol: 2, tokensValue: 0, positions: [{ value: 3, dryRun: true }, { value: 1, dryRun: false }] });
    expect(t2.netWorth).toBe(3);
  });
  it("no wallet balance = no net worth (never positions alone)", () => {
    expect(accountTotals({ sol: null, tokensValue: 0, positions: [{ value: 1, dryRun: false }] })).toMatchObject({ netWorth: null, complete: false, positionsValue: 1 });
  });
});

describe("chain summary (live)", () => {
  it("uses Meteora's wallet totals, per-pool win rate, plus DAMM V2 closes", () => {
    const pools = [
      { depositSol: 3.17, pnlSol: 0.02, feeSol: 0.05 },
      { depositSol: 1, pnlSol: -0.172, feeSol: 0.01 },
      { depositSol: 0.5, pnlSol: 0.01, feeSol: 0.002 },
    ];
    const s = chainSummary(pools, { pnlSol: -0.142, closedPositions: 4 }, [{ invested: 0.33, pnl: 0.03, fee: 0.004 }], 0.001, new Date("2026-11-25"), new Date("2026-12-02"));
    expect(s.totalClosed).toBe(5);
    expect(s.winRate).toBe(75);
    expect(s.totalProfit).toBeCloseTo(-0.112, 9);
    expect(s.feeEarned).toBeCloseTo(0.067, 9);
    expect(s.avgInvested).toBeCloseTo(5 / 4, 9);
  });
});

describe("chain ledger metrics", () => {
  const openedAt = new Date("2026-12-01T00:00:00Z");
  it("closed: everything came out, PnL = out + fees − in (no fake −100%)", () => {
    const m = positionMetrics({ invested: 0.5, value: 0, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt, closedAt: new Date("2026-12-01T00:21:00Z"), ledger: { in: 1.0432, out: 1.0120, fee: 0.0286 } });
    expect(m.invested).toBeCloseTo(1.0432, 9);
    expect(m.totalFee).toBeCloseTo(0.0286, 9);
    expect(m.pnl).toBeCloseTo(-0.0026, 9);
    expect(m.dpr).toBeCloseTo((-0.0026 / 1.0432) * 100 / (21 / 1440), 6);
  });
  it("open: current value counts, unclaimed fees too", () => {
    const m = positionMetrics({ invested: 0.5, value: 0.3, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0.001, openedAt, closedAt: null, ledger: { in: 0.5213, out: 0.23, fee: 0.0006 } }, new Date("2026-12-02T00:00:00Z"));
    expect(m.pnl).toBeCloseTo(0.3 + 0.23 + 0.0006 - 0.5213, 9);
    expect(m.totalFee).toBeCloseTo(0.0016, 9);
  });
});

describe("calendar month rows", () => {
  it("sums by close month, win rate over known PnL only, best/worst day, flips", async () => {
    const { monthStats } = await import("./portfolioMath.js");
    const d = (s: string) => new Date(`${s}T12:00:00Z`);
    const m = monthStats(
      [
        { at: d("2026-11-02"), pnl: 0.2, fee: 0.05 },
        { at: d("2026-11-02"), pnl: -0.05, fee: 0.01 },
        { at: d("2026-11-10"), pnl: -0.3, fee: 0.02 },
        { at: d("2026-11-11"), pnl: null, fee: 0.01 },
        { at: d("2026-12-01"), pnl: 0.1, fee: 0 },
      ],
      [d("2026-11-03"), d("2026-11-04"), d("2026-12-05")],
    );
    expect(m.map((x) => x.month)).toEqual(["2026-11", "2026-12"]);
    const nov = m[0]!;
    expect(nov).toMatchObject({ closes: 4, known: 3, wins: 1, flips: 2 });
    expect(nov.pnl).toBeCloseTo(-0.15);
    expect(nov.fee).toBeCloseTo(0.09);
    expect(nov.winRate).toBeCloseTo(1 / 3);
    expect(nov.best).toMatchObject({ day: "2026-11-02" });
    expect(nov.best!.pnl).toBeCloseTo(0.15);
    expect(nov.worst).toMatchObject({ day: "2026-11-10", pnl: -0.3 });
  });
});

describe("copyStats", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  const row = (o: Partial<import("./portfolioMath.js").PositionRowLike>): import("./portfolioMath.js").PositionRowLike => ({
    state: "CLOSED",
    depositedSol: 321_300_000n,
    currentValueSol: "0.32",
    claimedFeeSol: "0",
    compoundedFeeSol: "0",
    unclaimedFeeSol: "0",
    withdrawnSol: "0",
    openedAt: new Date("2026-12-15T06:00:00Z"),
    createdAt: new Date("2026-12-15T06:00:00Z"),
    closedAt: new Date("2026-12-15T06:05:00Z"),
    ledger: null,
    ...o,
  });
  it("short holds over the week mark the leader High-frequency; the ledger decides PnL", () => {
    const L = (inS: number, out: number) => ({ in: inS * 1e9, out: out * 1e9, fee: 0, at: new Date("2026-12-15T07:00:00Z").getTime() });
    const s = copyStats([row({ ledger: L(0.3213, 0.3203) }), row({ ledger: L(0.3213, 0.3193) }), row({ ledger: L(0.3213, 0.3223) })], 45_000, now);
    expect(s.closed7d).toBe(3);
    expect(s.avgHoldMinutes7d).toBeCloseTo(5, 6);
    expect(s.highFrequency).toBe(true);
    expect(s.pnlSol).toBeCloseTo(-0.002, 9);
    expect(s.feesPaid7dSol).toBeCloseTo(0.000045, 12);
  });
  it("unknown PnL is counted apart; unfunded closed copies are not trades; long holds are not High-frequency", () => {
    const s = copyStats(
      [row({ withdrawnSol: null }), row({ depositedSol: 0n, currentValueSol: null }), row({ closedAt: new Date("2026-12-15T09:00:00Z"), currentValueSol: "0.33" })],
      0,
      now,
    );
    expect(s.pnlMissing).toBe(1);
    expect(s.closed7d).toBe(2);
    expect(s.highFrequency).toBe(false);
    expect(s.pnlSol).toBeCloseTo(0.0087, 9);
  });
});

describe("ledger PnL % against peak capital", () => {
  it("PLEDGY: +0.309 SOL on 0.5 SOL put in is ~62 %, not 0.309 / 3.50", () => {
    const m = positionMetrics({ invested: 0, value: 0, claimedFee: 0, compoundedFee: 0, unclaimedFee: 0, openedAt: new Date(0), closedAt: new Date(13 * 3600_000), ledger: { in: 3.5, out: 3.492, fee: 0.317, peak: 0.5 } }, new Date(13 * 3600_000));
    expect(m.pnl).toBeCloseTo(0.309, 3);
    expect(m.invested).toBe(0.5);
    expect(m.pnlPct).toBeCloseTo(61.8, 1);
  });
});
