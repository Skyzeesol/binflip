import { describe, expect, it } from "vitest";
import { backoffMs } from "./ledgerSync.js";

describe("ledger sync backoff", () => {
  it("doubles from 1 min and stops at 30 min", () => {
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(2)).toBe(120_000);
    expect(backoffMs(4)).toBe(480_000);
    expect(backoffMs(10)).toBe(30 * 60_000);
  });
});
