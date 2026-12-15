import { describe, expect, it } from "vitest";
import { SimulationError, type BuiltTxs } from "@binflip/core";
import { StepError, isSlippageFailure, sendRebuilding } from "./deposit.js";

const built = { txs: [], extraSigners: new Map(), position: "P" } as unknown as BuiltTxs;
const onChain = new Error('transaction failed: {"InstructionError":[7,{"Custom":6004}]}');

describe("deposit retry", () => {
  it("recognises Meteora slippage failures, on chain and in simulation", () => {
    expect(isSlippageFailure(new StepError(0, onChain))).toBe(true);
    expect(isSlippageFailure(new SimulationError("simulation failed: x", ["Error Code: ExceededBinSlippageTolerance."]))).toBe(true);
    expect(isSlippageFailure(new Error('transaction failed: {"InstructionError":[8,{"Custom":6003}]}'))).toBe(true);
    expect(isSlippageFailure(new Error("blockhash expired"))).toBe(false);
  });

  it("rebuilds and resends when the first tx failed on price movement", async () => {
    let builds = 0;
    let sends = 0;
    const r = await sendRebuilding(
      async () => (builds++, built),
      async () => {
        sends++;
        if (sends < 3) throw new StepError(0, onChain);
        return "P";
      },
    );
    expect(r).toBe("P");
    expect(builds).toBe(3);
  });

  it("never retries after part of a chunked deposit landed", async () => {
    let sends = 0;
    await expect(sendRebuilding(async () => built, async () => (sends++, Promise.reject(new StepError(1, onChain))))).rejects.toThrow("6004");
    expect(sends).toBe(1);
  });

  it("does not retry other errors and stops after the last try", async () => {
    let sends = 0;
    await expect(sendRebuilding(async () => built, async () => (sends++, Promise.reject(new StepError(0, new Error("blockhash expired")))))).rejects.toThrow();
    expect(sends).toBe(1);
    sends = 0;
    await expect(sendRebuilding(async () => built, async () => (sends++, Promise.reject(new StepError(0, onChain))), undefined, 3)).rejects.toThrow();
    expect(sends).toBe(3);
  });
});
