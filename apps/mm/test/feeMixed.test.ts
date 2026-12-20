// A token-side position whose unclaimed fees are in SOL (pools that collect fees in the quote token)
// must still move: the fees are not liquidity on the SOL side. Pilot, ETCHY 16 Dec: 0.0115 SOL of fees
// against ~0.064 SOL of token after a dump held every move as "mixed" for hours.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { LiveMm } from "../src/live.js";
import { FakeChain, OWNER } from "./fakeChain.js";

const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

function make(c: FakeChain, stuckCloseSec?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmmix-"));
  const records: Array<Record<string, unknown>> = [];
  const mm = new LiveMm(c.builder() as never, c.sender() as never, new PublicKey(OWNER), {
    lotLamports: 100_000_000n, maxPositions: 3, reserveLamports: 150_000_000n, slippageBins: 0, priorityMicroLamports: 0, settleEveryMs: 0,
    stateFile: path.join(dir, "state.json"), killFile: path.join(dir, "STOP"), closeAllFile: path.join(dir, "CLOSE_ALL"), stuckCloseSec,
  }, { info() {}, warn() {}, error() {}, debug() {} } as never, (_k, obj) => records.push(obj));
  (mm as unknown as { jupiter: unknown }).jupiter = c.jupiter();
  const ours = () => [...(mm as unknown as { ours: Map<string, { position: string; range: { lower: number; upper: number; side: string } }> }).ours.values()];
  return { mm, records, ours };
}

/** Open, then let the price fall through: the position is all token, with `feeY` of SOL fees and `liqY` of SOL liquidity left. */
async function tokenSide(c: FakeChain, m: ReturnType<typeof make>, feeY: bigint, liqY = 0n) {
  c.binStep = 100;
  await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
  const p = m.ours()[0]!;
  const a = c.accounts.get(p.position)!;
  a.x = 1_000_000_000n; a.y = liqY; // bin step 100: at bin -30 the token is worth ~0.74 of its raw amount
  c.fees.set(p.position, { x: 0n, y: feeY });
  const at = p.range.lower - 30;
  c.active.set("P", at);
  m.mm.onTick("P", at);
  await flush();
  return { p, at };
}

afterEach(() => { vi.useRealTimers(); });

describe("rebalance with fees in SOL on a token-side position", () => {
  it("moves although the SOL fees are 18 % of the token's value", async () => {
    const c = new FakeChain();
    const m = make(c);
    const { at } = await tokenSide(c, m, 135_000_000n);
    expect(m.records.filter((r) => r.kind === "rebalance_dropped")).toHaveLength(0);
    expect(m.records.find((r) => r.kind === "rebalance")).toBeTruthy();
    expect(m.ours()[0]!.range).toMatchObject({ lower: at + 1, upper: at + 1, side: "token" });
  });

  it("SOL liquidity on the other side (not fees) is still held as mixed", async () => {
    const c = new FakeChain();
    const m = make(c);
    await tokenSide(c, m, 0n, 135_000_000n);
    expect(m.records.find((r) => r.kind === "rebalance_dropped")).toMatchObject({ reason: "mixed_at_sdk_bin" });
    expect(m.records.find((r) => r.kind === "rebalance")).toBeUndefined();
  });

  it("a move held for 10 minutes is reported once and shows in status", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const c = new FakeChain();
    const m = make(c);
    const { p, at } = await tokenSide(c, m, 0n, 135_000_000n);
    for (const dt of [300, 601, 900]) {
      vi.setSystemTime(t0 + dt * 1000);
      m.mm.onTick("P", at);
      await flush();
    }
    expect(m.records.filter((r) => r.kind === "rebalance_stuck")).toHaveLength(1);
    expect(m.mm.status()).toMatchObject({ rebalancesStuck: 1 });
    expect(m.mm.status().oldestRebalanceStuckSec).toBeGreaterThanOrEqual(900);
    // the SOL liquidity is gone (the bins really were crossed): the move goes through and the alarm clears
    c.accounts.get(p.position)!.y = 0n;
    m.mm.onTick("P", at);
    await flush();
    expect(m.records.find((r) => r.kind === "rebalance")).toBeTruthy();
    expect(m.mm.status()).toMatchObject({ rebalancesStuck: 0, oldestRebalanceStuckSec: null });
    expect(m.records.find((r) => r.kind === "stuck_close")).toBeUndefined(); // off unless configured
  });

  it("with the safety net on, a copy that cannot be moved is closed (and only once)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const c = new FakeChain();
    const m = make(c, 1200);
    const { p, at } = await tokenSide(c, m, 0n, 135_000_000n);
    for (const dt of [600, 1199]) {
      vi.setSystemTime(t0 + dt * 1000);
      m.mm.onTick("P", at);
      await flush();
    }
    expect(m.records.find((r) => r.kind === "stuck_close")).toBeUndefined();
    for (const dt of [1200, 1230]) {
      vi.setSystemTime(t0 + dt * 1000);
      m.mm.onTick("P", at);
      await flush();
    }
    expect(m.records.filter((r) => r.kind === "stuck_close")).toHaveLength(1);
    expect(m.records.find((r) => r.kind === "stuck_close")).toMatchObject({ position: p.position, reason: "mixed_at_sdk_bin" });
    expect(c.broadcasts.filter((b) => b.kind === "close")).toHaveLength(1);
    expect(c.accounts.has(p.position)).toBe(false);
    expect(m.mm.openCount).toBe(0);
  });
});
