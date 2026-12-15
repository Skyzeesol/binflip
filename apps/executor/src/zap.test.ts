import { describe, expect, it } from "vitest";
import { zapLeftover } from "./zap.js";

const reader = (balance: bigint | Error) => ({ tokenBalance: async () => (balance instanceof Error ? Promise.reject(balance) : balance) });

describe("zapLeftover", () => {
  it("no zap in the job: nothing to sell", async () => {
    expect(await zapLeftover(reader(500n), { position: "P" })).toBeNull();
  });
  it("the deposit after the zap failed: sells what the zap added, not tokens held before", async () => {
    expect(await zapLeftover(reader(1_500n), { position: "P", zap: { mint: "M", before: 1_000n } })).toEqual({ mint: "M", amount: 500n });
  });
  it("the deposit took the tokens: nothing left", async () => {
    expect(await zapLeftover(reader(1_000n), { position: "P", zap: { mint: "M", before: 1_000n } })).toBeNull();
  });
  it("balance read fails: sells nothing", async () => {
    expect(await zapLeftover(reader(new Error("rpc")), { position: null, zap: { mint: "M", before: 0n } })).toBeNull();
  });
});
