// Audit regressions (2a46516 review) for the live follow mode, on a simulated chain. Nothing is sent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { LiveMm } from "../src/live.js";
import { serviceTick } from "../src/tick.js";
import { FakeChain, OWNER, TOKEN } from "./fakeChain.js";

const LOT = 100_000_000n;
const RESERVE = 150_000_000n;
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

let readSlot = 0;
function make(c: FakeChain, o: { dir?: string; maxPositions?: number } = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "mmaudit-"));
  const records: Array<Record<string, unknown>> = [];
  const mm = new LiveMm(c.builder() as never, c.sender() as never, new PublicKey(OWNER), {
    lotLamports: LOT, maxPositions: o.maxPositions ?? 3, reserveLamports: RESERVE, slippageBins: 0, priorityMicroLamports: 0, settleEveryMs: 0,
    stateFile: path.join(dir, "state.json"), killFile: path.join(dir, "STOP"), closeAllFile: path.join(dir, "CLOSE_ALL"), sellFile: path.join(dir, "SELL.json"),
  }, { info() {}, warn() {}, error() {}, debug() {} } as never, (_k, obj) => records.push(obj));
  (mm as unknown as { jupiter: unknown }).jupiter = c.jupiter();
  const kinds = () => records.map((r) => `${r.kind}${r.reason ? `:${r.reason}` : ""}`);
  const ours = () => [...(mm as unknown as { ours: Map<string, { position: string; range: { lower: number; upper: number }; closeRequested?: boolean }> }).ours.values()];
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  const tick = (now = Math.floor(Date.now() / 1000)) =>
    serviceTick({ book: { pools: () => [], onTick: () => [], checkExits: () => [] }, live: mm, watcher: null, readPools: async (pools) => new Map(pools.map((p) => [p, { activeId: c.active.get(p) ?? 0, slot: ++readSlot }] as const)), write: () => {} }, now);
  return { mm, dir, records, kinds, ours, state, tick };
}

async function openOne(c: FakeChain, m: ReturnType<typeof make>, lp = "L1") {
  await m.mm.onLeaderOpen({ leaderPosition: lp, pool: "P", t: Math.floor(Date.now() / 1000) });
  return m.ours().find((p) => p)!;
}

afterEach(() => vi.useRealTimers());

describe("B1 one action at a time per position", () => {
  it("a pending close blocks new rebalances (zero parallel sends)", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p = await openOne(c, m);
    c.behaviours.close.push("pending");
    await m.mm.onLeaderClose("L1");
    m.mm.onTick("P", p.range.upper + 5); // far out of range: would rebalance
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open", "close"]);
    expect(c.maxParallelPerPosition).toBe(1);
  });

  it("a rebalance preparing for more than 30 s does not let a close run in parallel", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const c = new FakeChain();
    const m = make(c);
    const p = await openOne(c, m);
    c.holdNext("simulateWithdraw");
    m.mm.onTick("P", p.range.upper + 5);
    await flush();
    const closing = m.mm.onLeaderClose("L1");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]); // nothing while the rebalance holds the position
    c.release("simulateWithdraw");
    await vi.advanceTimersByTimeAsync(1_000);
    await closing;
    await flush();
    // the close request wins: the rebalance is dropped before signing, then the close runs alone
    expect(c.broadcasts.filter((b) => b.position).map((b) => b.kind)).toEqual(["open", "close"]);
    expect(c.maxParallelPerPosition).toBe(1);
  });
});

describe("B2 sales count what actually sold", () => {
  async function closed(c: FakeChain, m: ReturnType<typeof make>) {
    await openOne(c, m);
    await m.mm.onLeaderClose("L1");
  }

  it("pool takes 400 of 1000: 400 recorded as sold, 600 still owed, sold later; sell_done only at zero", async () => {
    const c = new FakeChain();
    c.poolSwapCapacity = 400n;
    const m = make(c);
    (m.mm as unknown as { jupiter: unknown }).jupiter = { quoteToSol: async () => { throw new Error("no route"); }, buildSwap: async () => { throw new Error("x"); } };
    await closed(c, m);
    expect(m.state().sales[0]).toMatchObject({ amount: "1000", sold: "400" });
    expect(m.kinds()).not.toContain("sell_done");
    c.poolSwapCapacity = 10n ** 30n;
    await m.tick(Math.floor(Date.now() / 1000) + 3600);
    await m.tick(Math.floor(Date.now() / 1000) + 7200);
    expect(c.token(TOKEN)).toBe(0n);
    expect(m.kinds().at(-1)).toBe("sell_done");
    expect(m.state().sales).toHaveLength(0);
  });

  it("partial fill with its reply lost: the tx's real 400 is counted at once, 600 kept", async () => {
    const c = new FakeChain();
    c.poolSwapCapacity = 400n;
    const m = make(c);
    (m.mm as unknown as { jupiter: unknown }).jupiter = { quoteToSol: async () => { throw new Error("no route"); }, buildSwap: async () => { throw new Error("x"); } };
    c.behaviours.swap.push("lost");
    await closed(c, m);
    expect(m.state().sales[0]).toMatchObject({ amount: "1000", sold: "400" });
    expect(m.state().sales[0].inFlight).toBeUndefined();
  });

  it("partial fill landed, then a crash before the reply: after restart the real 400 is counted, then more is sold", async () => {
    const c = new FakeChain();
    c.poolSwapCapacity = 400n;
    const noJup = { quoteToSol: async () => { throw new Error("no route"); }, buildSwap: async () => { throw new Error("x"); } };
    const m = make(c);
    (m.mm as unknown as { jupiter: unknown }).jupiter = noJup;
    c.behaviours.swap.push("landed_hang");
    await openOne(c, m);
    void m.mm.onLeaderClose("L1");
    await flush(50);
    expect(m.state().sales[0]).toMatchObject({ amount: "1000", sold: "0" });
    expect(m.state().sales[0].inFlight.sigs).toHaveLength(1);
    const r = make(c, { dir: m.dir });
    (r.mm as unknown as { jupiter: unknown }).jupiter = noJup;
    await r.tick();
    // 400 recovered from the landed tx + 400 sold now: 800, never "1000 sold"
    expect(r.state().sales[0]).toMatchObject({ amount: "1000", sold: "800" });
    expect(c.token(TOKEN)).toBe(200n);
  });

  it("a single zero-balance answer while 1000 is owed does not finish the sale", async () => {
    const c = new FakeChain();
    const m = make(c);
    await openOne(c, m);
    c.balanceGlitches.push("zero");
    await m.mm.onLeaderClose("L1");
    expect(m.kinds()).not.toContain("sell_done");
    expect(m.state().sales[0]).toMatchObject({ amount: "1000", sold: "0" });
    await m.tick(Math.floor(Date.now() / 1000) + 3600);
    await m.tick(Math.floor(Date.now() / 1000) + 7200);
    expect(c.token(TOKEN)).toBe(0n);
    expect(m.kinds().at(-1)).toBe("sell_done");
  });
});

describe("B5 ranges and budget follow the chain", () => {
  it("SDK clips the open range: we record the range the chain has", async () => {
    const c = new FakeChain();
    c.binStep = 20; // width 5: [-5, -1] planned at active 0
    const m = make(c);
    c.holdNext("open");
    const opening = m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    await flush();
    c.active.set("P", -3); // price moved while the open was being built: the SDK clips to [-5, -3]
    c.release("open");
    await opening;
    const p = m.ours()[0]!;
    const acct = c.accounts.get(p.position)!;
    expect({ lower: p.range.lower, upper: p.range.upper }).toEqual({ lower: acct.lower, upper: acct.upper });
  });

  it("SDK builds the rebalance against an active bin one off from our plan: our range is the chain's", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    const planned = p0.range.upper + 5;
    c.active.set("P", planned + 1); // the SDK refetches and sees one bin further
    m.mm.onTick("P", planned);
    await flush();
    const p = m.ours()[0]!;
    const acct = c.accounts.get(p.position)!;
    expect({ lower: p.range.lower, upper: p.range.upper }).toEqual({ lower: acct.lower, upper: acct.upper });
  });

  it("a move re-deposits only the side it moves to: SOL fees next to a token position stay out (leader: never both sides)", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    // the price fell through our SOL bin: the position is token now, plus SOL fees the program will claim
    const acct = c.accounts.get(p0.position)!;
    acct.x = 5_000_000n; acct.y = 190_000n;
    const at = p0.range.lower - 3; // 3 bins below: escape DOWN → token side above the price
    c.active.set("P", at);
    m.mm.onTick("P", at);
    await flush();
    const p = m.ours()[0]!;
    expect({ lower: p.range.lower, upper: p.range.upper }).toEqual({ lower: at + 1, upper: at + 1 }); // was [at-1, at+1]
  });

  it("a re-plan at the SDK's active bin simulates the withdrawal again (amounts depend on the price)", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    const planned = p0.range.upper + 5;
    c.active.set("P", planned + 1);
    const before = c.simulateWithdrawCalls;
    m.mm.onTick("P", planned);
    await flush();
    expect(c.simulateWithdrawCalls - before).toBe(2);
  });

  it("the SDK's active bin is back inside our range: the move is re-decided there and nothing is sent", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    c.active.set("P", p0.range.upper); // by the time the SDK reads it, the price is back in range
    m.mm.onTick("P", p0.range.upper + 5);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]);
    expect(m.kinds()).toContain("rebalance_dropped:no_move_at_sdk_bin");
    expect(m.ours()[0]!.range).toMatchObject({ lower: p0.range.lower, upper: p0.range.upper });
  });

  it("the SDK's active bin is within the trigger (1 bin out): no move", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    c.active.set("P", p0.range.upper + 1);
    m.mm.onTick("P", p0.range.upper + 5);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]);
  });

  it("the price crossed to the other side while preparing: the new side and the second simulation's amounts are used", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    // planned at 5 bins ABOVE (→ SOL side); the SDK sees 3 bins BELOW: our SOL bin was crossed → token
    const below = p0.range.lower - 3, planned = p0.range.upper + 5; // p0 is the live object: read before it moves
    c.active.set("P", below);
    const acct = c.accounts.get(p0.position)!;
    acct.x = 5_000_000n; acct.y = 189_810n;
    m.mm.onTick("P", planned);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open", "rebalance"]);
    const p = m.ours()[0]!;
    expect({ lower: p.range.lower, upper: p.range.upper }).toEqual({ lower: below + 1, upper: below + 1 }); // token side above the price
    const rec = m.records.find((r) => r.kind === "rebalance")!;
    expect(rec).toMatchObject({ active: below, plannedActive: planned, held: { x: "5000000", y: "189810" } });
    expect((rec.distance as number) < 0).toBe(true);
  });

  it("a read that saw the bin before the price crossed it: the amounts come from the SDK's simulation of the tx (pilot 30 Nov, 23:12)", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    const acct = c.accounts.get(p0.position)!;
    acct.x = 10_739_749_377n; acct.y = 0n; // all token now
    c.staleReads.push({ x: 1_066_000_000n, y: 0n }); // the earlier read saw a tenth of it
    const at = p0.range.lower - 3;
    c.active.set("P", at);
    m.mm.onTick("P", at);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open", "rebalance"]);
    const x0 = c.lastAdds[0]!.x0, px = Math.pow(1.01, at);
    // deposits (almost) all the tokens: x0 is in SOL units at the bin price (x / Σ 1/price(d) * price(at))
    expect(Number(x0) / (10_739_749_377 * 1.01 * px)).toBeGreaterThan(0.995);
  });

  it("a read that saw tokens where the SOL now is: the SOL side gets the SDK's SOL amount (pilot 30 Nov, 01:22)", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    const acct = c.accounts.get(p0.position)!;
    acct.x = 0n; acct.y = 7_541_251n;
    c.staleReads.push({ x: 960_000_000n, y: 20_480n });
    const at = p0.range.upper + 4; // escaped UP → SOL side
    c.active.set("P", at);
    m.mm.onTick("P", at);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open", "rebalance"]);
    expect(Number(c.lastAdds[0]!.y0)).toBeGreaterThan(7_541_251 * 0.995);
    expect(c.lastAdds[0]!.x0).toBe(0n);
  });

  it("a position that is NOT one-sided at the SDK's bin is not moved (no half deposit); the next tick reads again", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p0 = await openOne(c, m);
    const acct = c.accounts.get(p0.position)!;
    acct.x = 5_000_000_000n; acct.y = 3_000_000_000n; // a large part of the value on each side (bin prices ~1 here)
    const at = p0.range.lower - 3;
    c.active.set("P", at);
    m.mm.onTick("P", at);
    await flush();
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]);
    expect(m.kinds()).toContain("rebalance_dropped:mixed_at_sdk_bin");
  });

  it("restart re-reads every position's range from chain", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p = await openOne(c, m);
    c.accounts.get(p.position)!.lower -= 3; // the chain says otherwise than our state file
    const r = make(c, { dir: m.dir });
    await r.tick();
    expect(r.ours()[0]!.range.lower).toBe(c.accounts.get(p.position)!.lower);
  });

  it("balance exactly lot + reserve: the open is refused (fees + rent would dip into the reserve)", async () => {
    const c = new FakeChain();
    c.sol = LOT + RESERVE;
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    expect(m.kinds()).toEqual(["open_skipped:low_balance"]);
    expect(c.sol).toBe(LOT + RESERVE);
  });
});

describe("recovery and budget", () => {
  it("an older state file (string signatures everywhere) recovers close → sale end to end", async () => {
    const c = new FakeChain();
    const m = make(c);
    const p = await openOne(c, m);
    // the close landed before a crash; the old format stored bare strings
    c.behaviours.close.push("pending");
    await m.mm.onLeaderClose("L1");
    const sig = c.sigsOf("close")[0]!;
    c.land(sig);
    const st = m.state();
    st.positions[0].closeSigs = st.positions[0].closeSigs.map((x: { sig: string }) => x.sig);
    fs.writeFileSync(path.join(m.dir, "state.json"), JSON.stringify(st));
    const r = make(c, { dir: m.dir });
    await r.tick();
    await r.tick(Math.floor(Date.now() / 1000) + 60);
    expect(r.kinds()).toContain("close_verified:leader_closed");
    expect(r.kinds().at(-1)).toBe("sell_done");
    expect(c.token(TOKEN)).toBe(0n);
    expect(p.position).toBeTruthy();
  });

  it("three concurrent opens with money for two: exactly two open; a failed preparation frees its budget", async () => {
    const c = new FakeChain();
    // each open spends lot + 0.06 SOL (rent/fees) in the fake: room for exactly two above the reserve
    c.sol = RESERVE + 2n * (LOT + 60_000_000n) + 1n;
    const m = make(c, { maxPositions: 5 });
    c.holdNext("poolInfo");
    const t = Math.floor(Date.now() / 1000);
    const all = ["L1", "L2", "L3"].map((lp) => m.mm.onLeaderOpen({ leaderPosition: lp, pool: "P", t }));
    await flush();
    c.release("poolInfo");
    await Promise.all(all);
    expect(c.broadcasts.filter((b) => b.kind === "open")).toHaveLength(2);
    expect(m.kinds().filter((k) => k === "open_skipped:low_balance")).toHaveLength(1);
  });

  it("a failed preparation releases its reservation", async () => {
    const c = new FakeChain();
    c.sol = RESERVE + (LOT + 60_000_000n) + 1n; // room for one
    const m = make(c);
    c.behaviours.open.push("fail");
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    await m.mm.onLeaderOpen({ leaderPosition: "L2", pool: "P", t: Math.floor(Date.now() / 1000) });
    expect(c.broadcasts.filter((b) => b.kind === "open")).toHaveLength(2);
    expect(m.ours()).toHaveLength(1);
  });

  it("restart with an unresolved open: its simulated spend (not just the lot) stays reserved; an open that would dip into the reserve is refused", async () => {
    const c = new FakeChain();
    // room for exactly ONE open (lot + 0.06 SOL rent/fees) above the reserve, plus a lot: the old
    // restart accounting reserved only the lot and let a second open through
    c.sol = RESERVE + 2n * LOT + 60_000_000n + 1n;
    const m = make(c);
    c.behaviours.open.push("hang"); // signed and broadcast, then the process dies (never landed)
    void m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    await flush(50);
    expect(m.state().opening[0]).toMatchObject({ leaderPosition: "L1", spend: String(LOT + 60_000_000n) });
    const r = make(c, { dir: m.dir });
    await r.mm.onLeaderOpen({ leaderPosition: "L2", pool: "P", t: Math.floor(Date.now() / 1000) });
    expect(r.kinds()).toEqual(["open_skipped:low_balance"]);
    expect(c.broadcasts.filter((b) => b.kind === "open")).toHaveLength(1);
  });

  it("CLOSE_ALL while an older sale's balance read hangs: the other position's close intent is persisted and its close goes on; the sale stays owed", async () => {
    const c = new FakeChain();
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: Math.floor(Date.now() / 1000) });
    await m.mm.onLeaderOpen({ leaderPosition: "L2", pool: "P", t: Math.floor(Date.now() / 1000) });
    c.balanceGlitches.push("error"); // L1's sale fails once: owed, retried later
    await m.mm.onLeaderClose("L1");
    expect(m.state().sales).toHaveLength(1);
    c.balanceGlitches.push("hang"); // the retry's balance read never answers
    fs.writeFileSync(path.join(m.dir, "CLOSE_ALL"), "");
    void m.tick(Math.floor(Date.now() / 1000) + 3600); // not awaited: it waits (bounded) on the stuck sale at the end
    await flush(80);
    const l2 = m.state().positions.find((p: { leaderPosition: string }) => p.leaderPosition === "L2");
    // L2's close went through (or at least its intent is on disk) while L1's sale hangs
    expect(l2 === undefined || l2.closeRequested === true).toBe(true);
    expect(c.broadcasts.filter((b) => b.kind === "close")).toHaveLength(2);
    expect(m.state().sales.map((x: { leaderPosition: string }) => x.leaderPosition)).toContain("L1");
  });

  it("CLOSE_ALL while the service tick's price read hangs: started from serviceTick, the close intent reaches disk and the close goes on", async () => {
    const c = new FakeChain();
    const m = make(c);
    await openOne(c, m);
    fs.writeFileSync(path.join(m.dir, "CLOSE_ALL"), "");
    const hangingRead = () => new Promise<Map<string, { activeId: number; slot?: number }>>(() => {});
    void serviceTick({ book: { pools: () => [], onTick: () => [], checkExits: () => [] }, live: m.mm, watcher: null, readPools: hangingRead, write: () => {} });
    await flush(60);
    // the price read never answered, yet the close intent was persisted and the close was sent
    const pos = m.state().positions as Array<{ closeRequested?: boolean }>;
    expect(pos.length === 0 || pos.every((p) => p.closeRequested === true)).toBe(true);
    expect(c.broadcasts.filter((b) => b.kind === "close")).toHaveLength(1);
  });
});


describe("hand-closed positions and wallet token sales", () => {
  const LEADER_POS = "7RmgHcEEmfTfP84maFNZKHiEaxK6J2wg1EqcLjdouqJo";
  it("our position closed outside the bot (wallet app) is dropped after two checks; nothing is sent", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.accounts.set(LEADER_POS, { pool: "P", lower: 0, upper: 0, x: 0n, y: 1n }); // the leader's position still exists
    const p = await openOne(c, m, LEADER_POS);
    c.accounts.delete(p.position); // closed by hand
    await m.mm.reconcileLeaderPositions();
    expect(m.mm.openCount).toBe(1); // one empty answer is not enough
    await m.mm.reconcileLeaderPositions();
    await flush();
    expect(m.mm.openCount).toBe(0);
    expect(m.kinds()).toContain("own_position_gone");
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]);
  });

  it("a position that reappears between checks is kept", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.accounts.set(LEADER_POS, { pool: "P", lower: 0, upper: 0, x: 0n, y: 1n });
    const p = await openOne(c, m, LEADER_POS);
    const acct = c.accounts.get(p.position)!;
    c.accounts.delete(p.position);
    await m.mm.reconcileLeaderPositions();
    c.accounts.set(p.position, acct); // a lagging node, then the account again
    await m.mm.reconcileLeaderPositions();
    c.accounts.delete(p.position);
    await m.mm.reconcileLeaderPositions();
    expect(m.mm.openCount).toBe(1);
  });

  it("SELL.json sells the wallet's balance of a mint through the normal sale path; the file is consumed", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.tokens.set(TOKEN, 11_732_000_000n);
    fs.writeFileSync(path.join(m.dir, "SELL.json"), JSON.stringify([{ mint: TOKEN, pool: "P" }, { mint: "So11111111111111111111111111111111111111112", pool: "P" }, { mint: "Other1111111111111111111111111111111111111", pool: "" }]));
    await m.tick();
    await m.tick(Math.floor(Date.now() / 1000) + 60);
    expect(c.token(TOKEN)).toBe(0n);
    expect(m.records.map((r) => r.kind)).toEqual(["sell_requested", "sell_request_refused", "sell_request_refused", "sell_amount", "sell", "sell_done"]);
    expect(m.records.filter((r) => r.kind === "sell_request_refused").map((r) => r.reason)).toEqual(["wsol", "mint_and_pool_required"]);
    expect(fs.existsSync(path.join(m.dir, "SELL.json"))).toBe(false);
    expect(m.state().sales).toHaveLength(0);
  });

  it("hand-close path: an account that is back at the final read is kept, and nothing is ever sent", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.accounts.set(LEADER_POS, { pool: "P", lower: 0, upper: 0, x: 0n, y: 1n });
    const p = await openOne(c, m, LEADER_POS);
    const acct = c.accounts.get(p.position)!;
    c.accounts.delete(p.position);
    // the third (final) read sees the account again: a lagging node answered the first two
    await m.mm.reconcileLeaderPositions();
    const orig = (m.mm as unknown as { builder: { connection: { getAccountInfo: (...a: unknown[]) => Promise<unknown> } } }).builder.connection;
    const real = orig.getAccountInfo.bind(orig);
    orig.getAccountInfo = async (...a: unknown[]) => { c.accounts.set(p.position, acct); return real(...a); };
    await m.mm.reconcileLeaderPositions();
    await flush();
    expect(m.mm.openCount).toBe(1);
    expect(c.broadcasts.map((b) => b.kind)).toEqual(["open"]);
    expect(m.kinds()).not.toContain("own_position_gone");
  });

  it("SELL.json with a failing balance read: the request stays queued and is sold on a later pass", async () => {
    const c = new FakeChain();
    const m = make(c);
    c.tokens.set(TOKEN, 5_000n);
    c.balanceGlitches.push("error");
    fs.writeFileSync(path.join(m.dir, "SELL.json"), JSON.stringify([{ mint: TOKEN, pool: "P" }]));
    await m.tick();
    expect(m.state().sales).toHaveLength(1); // queued, not dropped
    expect(m.kinds()).toContain("sell_waiting_balance");
    await m.tick(Math.floor(Date.now() / 1000) + 3600);
    await m.tick(Math.floor(Date.now() / 1000) + 7200);
    expect(c.token(TOKEN)).toBe(0n);
    expect(m.kinds()).toContain("sell_done");
  });
});
