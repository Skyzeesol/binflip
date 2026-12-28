import { describe, expect, it } from "vitest";
import { saleOutcome, stillHolding } from "./swapback.js";

describe("saleOutcome", () => {
  it("a full sale is done", () => {
    expect(saleOutcome(389_133_690_333n, 389_133_690_333n, 0n)).toEqual({ done: true, rest: 0n, soldSoFar: 389_133_690_333n });
  });
  it("a partial pool fill keeps the rest for the next attempt (the H3GCCB2X case)", () => {
    expect(saleOutcome(389_133_690_333n, 169_028_594_013n, 0n)).toEqual({ done: false, rest: 220_105_096_320n, soldSoFar: 169_028_594_013n });
  });
  it("adds up across attempts", () => {
    expect(saleOutcome(220_105_096_320n, 220_105_096_320n, 169_028_594_013n)).toEqual({ done: true, rest: 0n, soldSoFar: 389_133_690_333n });
  });
});

describe("stillHolding (retention watch)", () => {
  it("a sale in its hold time is watched", () => {
    expect(stillHolding({ status: "planned", reason: "holding" })).toBe(true);
  });
  it("an early-sold or sell-now sale is not promoted again (28 Dec notification loop)", () => {
    expect(stillHolding({ status: "planned", reason: "holding_early_sell" })).toBe(false);
    expect(stillHolding({ status: "planned", reason: "holding_sell_now" })).toBe(false);
  });
  it("a sale waiting out a retry backoff, sold, skipped or gone is not watched", () => {
    expect(stillHolding({ status: "planned", reason: "tokens_left_retrying" })).toBe(false);
    expect(stillHolding({ status: "confirmed", reason: "retention_sold" })).toBe(false);
    expect(stillHolding({ status: "skipped", reason: "no_tokens_left" })).toBe(false);
    expect(stillHolding(undefined)).toBe(false);
  });
});
