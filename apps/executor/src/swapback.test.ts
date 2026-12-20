import { describe, expect, it } from "vitest";
import { saleOutcome } from "./swapback.js";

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
