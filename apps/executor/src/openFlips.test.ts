import { describe, expect, it } from "vitest";
import { heldByOpenFlips } from "./openFlips.js";

describe("heldByOpenFlips", () => {
  it("counts token a down flip removed but never added back (humanso, 23 Dec: 44,814 tokens)", () => {
    const plan = { stage: "removed", received: "44814103609", signatures: ["a"], withdraw: { from: 1, to: 5, side: "x" } };
    expect(heldByOpenFlips([plan])).toBe(44814103609n);
  });
  it("ignores flips not yet reconciled, back flips (SOL) and finished ones", () => {
    expect(heldByOpenFlips([
      { stage: "planned", signatures: [] },
      { stage: "removed", received: "500", signatures: [], withdraw: { from: 1, to: 2, side: "y" } },
      { stage: "added", received: "700", signatures: [] },
      { stage: "removed", received: "oops", signatures: [] },
      null,
    ])).toBe(0n);
  });
  it("old records without a side are down flips", () => {
    expect(heldByOpenFlips([{ stage: "removed", received: "12", signatures: [] }])).toBe(12n);
  });
});
