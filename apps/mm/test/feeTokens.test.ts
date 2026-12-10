// Fee tokens claimed by moves are sold with the close; empty token accounts are closed (rent back).
// Simulated chain only: nothing is sent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { LiveMm } from "../src/live.js";
import { FakeChain, OWNER, TOKEN } from "./fakeChain.js";

const LOT = 100_000_000n;
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

function make(c: FakeChain, closeEmptyAccountsMs?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmfee-"));
  const records: Array<Record<string, unknown>> = [];
  const mm = new LiveMm(c.builder() as never, c.sender() as never, new PublicKey(OWNER), {
    lotLamports: LOT, maxPositions: 3, reserveLamports: 150_000_000n, slippageBins: 0, priorityMicroLamports: 0, settleEveryMs: 0,
    stateFile: path.join(dir, "state.json"), killFile: path.join(dir, "STOP"), closeAllFile: path.join(dir, "CLOSE_ALL"), sellFile: path.join(dir, "SELL.json"),
    closeEmptyAccountsMs,
  }, { info() {}, warn() {}, error() {}, debug() {} } as never, (_k, obj) => records.push(obj));
  (mm as unknown as { jupiter: unknown }).jupiter = c.jupiter();
  const ours = () => [...(mm as unknown as { ours: Map<string, { position: string; range: { lower: number; upper: number } }> }).ours.values()];
  return { mm, records, ours, kinds: () => records.map((r) => r.kind) };
}

/** Open, then move twice (price far above, then far below): each move claims `fee` tokens. */
async function openAndMoveTwice(c: FakeChain, m: ReturnType<typeof make>) {
  await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
  for (const step of [+5, -5]) {
    const p = m.ours()[0]!;
    const acct = c.accounts.get(p.position)!;
    const at = step > 0 ? p.range.upper + step : p.range.lower + step;
    if (step < 0) { acct.x = 5_000_000n; acct.y = 0n; } // the price fell through: token now
    c.active.set("P", at);
    m.mm.onTick("P", at);
    await flush();
  }
}

describe("tokens claimed by moves are sold with the close", () => {
  it("two moves claim 50 each, the close releases 1000: 1100 sold, the wallet ends at zero", async () => {
    const c = new FakeChain();
    c.moveReleasesToken = 50n;
    const m = make(c);
    await openAndMoveTwice(c, m);
    expect(c.sigsOf("rebalance")).toHaveLength(2);
    expect(c.token(TOKEN)).toBe(100n);
    await m.mm.onLeaderClose("L1");
    await flush();
    expect(m.records.find((r) => r.kind === "sell_amount")).toMatchObject({ amount: "1100", fromClose: "1000", fromMoves: "100", moves: 2 });
    await m.mm.checkIdle(Math.floor(Date.now() / 1000) + 3600);
    expect(m.kinds()).toContain("sell_done");
    expect(c.token(TOKEN)).toBe(0n);
  });

  it("tokens of the same mint from elsewhere stay: only close + move amounts are sold", async () => {
    const c = new FakeChain();
    c.moveReleasesToken = 50n;
    c.tokens.set(TOKEN, 500n); // held before we opened
    const m = make(c);
    await openAndMoveTwice(c, m);
    await m.mm.onLeaderClose("L1");
    await flush();
    expect(c.token(TOKEN)).toBe(500n);
  });

  it("a move whose reply was lost (confirmed later) is counted too", async () => {
    const c = new FakeChain();
    c.moveReleasesToken = 70n;
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    const p = m.ours()[0]!;
    c.behaviours.rebalance.push("lost");
    c.active.set("P", p.range.upper + 5);
    m.mm.onTick("P", p.range.upper + 5);
    await flush();
    expect(m.kinds()).toContain("rebalance_uncertain");
    await m.mm.onLeaderClose("L1"); // close settles the move first, then closes
    await flush();
    expect(m.records.find((r) => r.kind === "sell_amount")).toMatchObject({ fromMoves: "70", moves: 1 });
    expect(c.token(TOKEN)).toBe(0n);
  });

  it("no moves: the sale is the close amount, as before", async () => {
    const c = new FakeChain();
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    await m.mm.onLeaderClose("L1");
    await flush();
    expect(m.records.find((r) => r.kind === "sell_amount")).toMatchObject({ amount: "1000", fromMoves: "0", moves: 0 });
  });
});

describe("empty token accounts are closed for mints nothing uses", () => {
  const now = () => Math.floor(Date.now() / 1000);

  it("while the position is open its mint's account is kept; after the sale it is closed with other empties", async () => {
    const c = new FakeChain();
    c.tokenAccounts.set("ataToken", TOKEN);
    c.tokenAccounts.set("ataOld", "OldMint11111111111111111111111111111111111");
    c.tokenAccounts.set("ataFull", "FullMint1111111111111111111111111111111111");
    c.tokens.set("FullMint1111111111111111111111111111111111", 7n);
    const m = make(c, 1);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: now() });
    await m.mm.checkIdle(now());
    expect(c.closedAccounts).toEqual(["ataOld"]); // TOKEN in use, FullMint holds 7
    await m.mm.onLeaderClose("L1");
    await flush();
    await m.mm.checkIdle(now() + 3600); // the sale finishes on this pass; the sweep waits for its interval
    expect(m.kinds()).toContain("sell_done");
    await new Promise((r) => setTimeout(r, 5));
    await m.mm.checkIdle(now());
    expect(c.closedAccounts).toEqual(["ataOld", "ataToken"]);
    expect(m.records.filter((r) => r.kind === "accounts_closed").map((r) => r.count)).toEqual([1, 1]);
  });

  it("off unless configured; never while an open is being resolved", async () => {
    const c = new FakeChain();
    c.tokenAccounts.set("ataOld", "OldMint11111111111111111111111111111111111");
    const off = make(c);
    await off.mm.checkIdle(now());
    expect(c.closedAccounts).toEqual([]);
    const m = make(c, 1);
    (m.mm as unknown as { opening: Map<string, unknown> }).opening.set("Lx", {});
    (m.mm as unknown as { recoverOpening: () => Promise<void> }).recoverOpening = async () => {};
    await m.mm.checkIdle(now());
    expect(c.closedAccounts).toEqual([]);
  });

  it("a failed close is not retried in this process", async () => {
    const c = new FakeChain();
    c.tokenAccounts.set("ataOld", "OldMint11111111111111111111111111111111111");
    c.behaviours.closeAccounts.push("fail");
    const m = make(c, 1);
    await m.mm.checkIdle(now());
    await new Promise((r) => setTimeout(r, 5));
    await m.mm.checkIdle(now());
    expect(m.kinds().filter((k) => k === "accounts_close_failed")).toHaveLength(1);
    expect(c.broadcasts.filter((b) => b.kind === "closeAccounts")).toHaveLength(1);
  });
});
