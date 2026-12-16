// A close's sale must not take the token that moves of OTHER open positions of the same mint left in
// the wallet, and a sale whose owed token is gone ends as `sell_short` instead of waiting for days.
// Pilot, 16 Dec: ETCHY / Hzwq sales took each other's move leftovers; the last one in the chain
// waited on a 0 balance (tries 51) and kept the health check red.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { LiveMm } from "../src/live.js";
import { FakeChain, OWNER, TOKEN } from "./fakeChain.js";

const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const nowSec = () => Math.floor(Date.now() / 1000);

function make(c: FakeChain) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmshort-"));
  const records: Array<Record<string, unknown>> = [];
  const mm = new LiveMm(c.builder() as never, c.sender() as never, new PublicKey(OWNER), {
    lotLamports: 100_000_000n, maxPositions: 3, reserveLamports: 150_000_000n, slippageBins: 0, priorityMicroLamports: 0, settleEveryMs: 0,
    stateFile: path.join(dir, "state.json"), killFile: path.join(dir, "STOP"), closeAllFile: path.join(dir, "CLOSE_ALL"), sellFile: path.join(dir, "SELL.json"),
  }, { info() {}, warn() {}, error() {}, debug() {} } as never, (_k, obj) => records.push(obj));
  (mm as unknown as { jupiter: unknown }).jupiter = c.jupiter();
  const ours = () => [...(mm as unknown as { ours: Map<string, { leaderPosition: string; range: { lower: number; upper: number } }> }).ours.values()];
  return { mm, records, ours, of: (k: string) => records.filter((r) => r.kind === k) };
}

/** One move of the copy of `lp`: each move leaves `c.moveReleasesToken` in the wallet. */
async function moveOnce(c: FakeChain, m: ReturnType<typeof make>, lp: string, pool: string) {
  const p = m.ours().find((x) => x.leaderPosition === lp)!;
  const at = p.range.upper + 5;
  c.active.set(pool, at);
  m.mm.onTick(pool, at);
  await flush();
  await m.mm.checkIdle(nowSec());
  await flush();
}

async function passes(m: ReturnType<typeof make>, from: number, n: number) {
  for (let i = 0; i < n; i++) { await m.mm.checkIdle(from + i * 3600); await flush(); }
}

describe("sale of a close next to another open position of the same mint", () => {
  it("leaves the other position's move leftovers alone and ends short instead of waiting", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.moveReleasesToken = 500n;
    await m.mm.onLeaderOpen({ leaderPosition: "LA", pool: "PA", t: nowSec() });
    await m.mm.onLeaderOpen({ leaderPosition: "LB", pool: "PB", t: nowSec() });
    await moveOnce(c, m, "LA", "PA");
    await moveOnce(c, m, "LB", "PB");
    expect(c.token(TOKEN)).toBe(1000n);
    c.tokens.set(TOKEN, 500n); // an earlier sale of this mint already sold A's leftover

    await m.mm.onLeaderClose("LA"); // A owed: close 1000 + its move 500; in the wallet: 1500, of it 500 B's
    await flush();
    await passes(m, nowSec() + 60, 4);
    expect(m.of("sell")[0]).toMatchObject({ amount: "1000" });
    expect(m.of("sell_short")).toHaveLength(1);
    expect(m.of("sell_short")[0]).toMatchObject({ missing: "500", heldByOpen: "500" });
    expect(c.token(TOKEN)).toBe(500n); // B's
    expect(m.mm.status().oldestSaleSec).toBeNull();

    await m.mm.onLeaderClose("LB"); // B owed: close 1000 + its move 500, all in the wallet
    await flush();
    await passes(m, nowSec() + 20_000, 2);
    expect(m.of("sell_done")).toHaveLength(1);
    expect(m.of("sell_short")).toHaveLength(1);
    expect(c.token(TOKEN)).toBe(0n);
  });

  it("a 0 balance read right after a close is waited out, not ended short at once", async () => {
    const c = new FakeChain();
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: nowSec() });
    c.balanceGlitches.push("zero", "zero");
    await m.mm.onLeaderClose("L1");
    await flush();
    await passes(m, nowSec() + 60, 3);
    expect(m.of("sell_waiting_balance").length).toBeGreaterThanOrEqual(1);
    expect(m.of("sell_short")).toHaveLength(0);
    expect(m.of("sell_done")).toHaveLength(1);
    expect(c.token(TOKEN)).toBe(0n);
  });
});
