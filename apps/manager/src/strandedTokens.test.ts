import { describe, expect, it } from "vitest";
import { strandedCheck, STRANDED_SETTLE_MS } from "./strandedTokens.js";

const now = Date.parse("2026-12-20T12:00:00Z");
const closed = (msAgo: number) => ({ state: "CLOSED", closedAt: new Date(now - msAgo) });

describe("strandedCheck", () => {
  it("sells tokens of our closed position after the settle time", () => {
    expect(strandedCheck({ positions: [closed(STRANDED_SETTLE_MS + 1)], saleRunning: false, valueLamports: 94_847_417, now })).toEqual({ sell: true });
  });
  it("never touches tokens the bot never LP'd in", () => {
    expect(strandedCheck({ positions: [], saleRunning: false, valueLamports: 1e9, now })).toEqual({ sell: false, why: "not_ours" });
  });
  it("waits while a position with the token is open (flip / auto-rebalance between steps)", () => {
    expect(strandedCheck({ positions: [closed(1e9), { state: "ACTIVE", closedAt: null }], saleRunning: false, valueLamports: 1e9, now }).sell).toBe(false);
  });
  it("lets the close's own swap-back go first", () => {
    expect(strandedCheck({ positions: [closed(60_000)], saleRunning: false, valueLamports: 1e9, now })).toEqual({ sell: false, why: "settling" });
  });
  it("does not start a second sale", () => {
    expect(strandedCheck({ positions: [closed(1e9)], saleRunning: true, valueLamports: 1e9, now })).toEqual({ sell: false, why: "sale_running" });
  });
  it("skips dust and unknown value", () => {
    expect(strandedCheck({ positions: [closed(1e9)], saleRunning: false, valueLamports: 13_000, now })).toEqual({ sell: false, why: "dust" });
    expect(strandedCheck({ positions: [closed(1e9)], saleRunning: false, valueLamports: null, now })).toEqual({ sell: false, why: "no_value" });
  });
});
