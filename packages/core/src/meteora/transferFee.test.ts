// Token-2022 transfer fees and the rebalance slippage bound. The records are the real TransferFeeConfig
// extensions of two pilot tokens (20 Dec: 1 %, ZCAT 18 Dec: 3 %) whose moves all failed on chain with
// ExceededAmountSlippageTolerance at the SDK's 1 % bound.
import { describe, expect, it } from "vitest";
import { slippageWithTransferFee, transferFeeBps } from "./dlmmTx.js";

const ONE_PCT = "AQBsAKRL3+95xwOERQCnkTrGWWSBqjq4hfXG439W/bwbJdxZQC1cr3qXxTSXZY5WGyYj0OOPU0DyCK3VCk70VAsKyy5gh4L/BAAAAAcEAAAAAAAAAIDGpH6NAwBkAAcEAAAAAAAAAIDGpH6NAwBkAA==";
const THREE_PCT = "AQBsAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQC1cr3qXxTSXZY5WGyYj0OOPU0DyCK3VCk70VAsKyy4AAAAAAAAAAAEEAAAAAAAAAABkp7O24A0sAQEEAAAAAAAAAABkp7O24A0sAQ==";
const tlv = (b64: string) => Buffer.from(b64, "base64");
/** Another extension in front (e.g. MetadataPointer, type 18, 64 bytes), as on real mints. */
const behind = (rec: Buffer) => Buffer.concat([Buffer.from([18, 0, 64, 0]), Buffer.alloc(64), rec]);

describe("transferFeeBps", () => {
  it("reads the fee of real Token-2022 mints", () => {
    expect(transferFeeBps(tlv(ONE_PCT))).toBe(100);
    expect(transferFeeBps(tlv(THREE_PCT))).toBe(300);
  });

  it("finds the record behind other extensions", () => {
    expect(transferFeeBps(behind(tlv(THREE_PCT)))).toBe(300);
  });

  it("is 0 for a plain mint, other extensions only, or broken data", () => {
    expect(transferFeeBps(undefined)).toBe(0);
    expect(transferFeeBps(Buffer.alloc(0))).toBe(0);
    expect(transferFeeBps(Buffer.concat([Buffer.from([18, 0, 64, 0]), Buffer.alloc(64)]))).toBe(0);
    expect(transferFeeBps(tlv(ONE_PCT).subarray(0, 40))).toBe(0);
  });

  it("takes the larger of the older and newer fee", () => {
    const r = Buffer.from(tlv(ONE_PCT));
    r.writeUInt16LE(250, 4 + 72 + 18 + 16); // newer fee 2.5 % from a later epoch
    expect(transferFeeBps(r)).toBe(250);
  });
});

describe("slippageWithTransferFee", () => {
  it("leaves plain tokens at the asked bound", () => {
    expect(slippageWithTransferFee(1, 0, 0)).toBe(1);
  });

  it("widens the bound past the fee", () => {
    expect(slippageWithTransferFee(1, 100, 0)).toBeCloseTo(2.5);
    expect(slippageWithTransferFee(1, 0, 300)).toBeCloseTo(4.5);
    expect(slippageWithTransferFee(1, 100, 300)).toBeCloseTo(4.5);
    expect(slippageWithTransferFee(1, 100_00, 0)).toBe(100);
  });
});
