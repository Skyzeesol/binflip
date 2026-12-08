// Audit B3 (leader feed) and B4 (strict opens, stale observations). Fakes only, nothing sent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LeaderFeed, ProviderError, feedStateFile, pollAll, type SigInfo } from "../src/leaderFeed.js";
import { leaderEvents, liveOpenAllowed } from "../src/leaderEvents.js";
import { SlotGate } from "../src/slotGate.js";
import { serviceTick } from "../src/tick.js";

const LEADER = "Leader1111111111111111111111111111111111111";

/** A leader history on a fake RPC: signatures newest first, like getSignaturesForAddress. */
class FakeHistory {
  sigs: SigInfo[] = []; // oldest first internally
  unreadable = new Set<string>();
  throwOn = new Set<string>(); // getTransaction throws (RPC error)
  down = false; // the whole provider fails
  partial = false; // signature listing works, transaction reads and the health probe fail
  push(n: number, tag = "tx") {
    for (let i = 0; i < n; i++) {
      const slot = 1000 + this.sigs.length;
      this.sigs.push({ signature: `${tag}${this.sigs.length}`, slot, err: null, blockTime: slot });
    }
  }
  rpc() {
    return {
      getSignaturesForAddress: async (_a: string, o: { limit: number; before?: string; until?: string }) => {
        let list = [...this.sigs].reverse(); // newest first
        if (o.before) list = list.slice(list.findIndex((s) => s.signature === o.before) + 1);
        if (o.until) { const i = list.findIndex((s) => s.signature === o.until); if (i >= 0) list = list.slice(0, i); }
        return list.slice(0, o.limit);
      },
      health: async () => { if (this.down || this.partial) throw new Error("503"); },
      getTransaction: async (sig: string) => {
        if (this.down || this.partial || this.throwOn.has(sig)) throw new Error("503");
        const s = this.sigs.find((x) => x.signature === sig)!;
        return { meta: this.unreadable.has(sig) ? null : {}, slot: s.slot, blockTime: s.blockTime, sig };
      },
    };
  }
}

describe("B3 leader feed: downtime, >200 events, a broken tx and replay, in one run", () => {
  it("sees every leader tx exactly in order; the broken one is retried late, never blocking", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const file = path.join(dir, "feed.json");
    const h = new FakeHistory();
    h.push(5, "old"); // before we ever started
    const handled: Array<{ sig: string; late: boolean }> = [];
    const mk = (crashOn?: string) =>
      new LeaderFeed(h.rpc(), LEADER, file, async (tx, info) => {
        handled.push({ sig: info.signature, late: info.late });
        if (info.signature === crashOn) await new Promise(() => {}); // the process dies here: handled, progress not saved
      }, { pageSize: 50, maxTries: 3, onUnreadable: (s) => unreadable.push(s) });
    const unreadable: string[] = [];

    // first start: from "now"
    let f = mk();
    await f.poll();
    expect(handled).toEqual([]);
    // downtime: 220 leader txs (incl. a close at #7 and one with meta null at #10) while we are down
    h.push(220);
    const closeSig = h.sigs[5 + 7]!.signature;
    const broken = h.sigs[5 + 10]!.signature;
    h.unreadable.add(broken);
    // restart from the persisted cursor; a crash right after handling tx #30 (before progress saved)
    const crashSig = h.sigs[5 + 30]!.signature;
    f = mk(crashSig);
    void f.poll();
    for (let i = 0; i < 400 && !handled.some((x) => x.sig === crashSig); i++) await new Promise((r) => setImmediate(r));
    // restart again: replays #30 (at-least-once), continues to the end
    f = mk();
    await f.poll();
    const inOrder = handled.filter((x) => !x.late).map((x) => x.sig);
    const expected = h.sigs.slice(5).map((s) => s.signature).filter((s) => s !== broken);
    expect([...new Set(inOrder)]).toEqual(expected); // nothing lost, in order, the close included
    expect(inOrder).toContain(closeSig);
    expect(inOrder.filter((s) => s === crashSig)).toHaveLength(2); // replayed once: handlers must be idempotent
    expect(inOrder.length).toBe(expected.length + 1);
    // the broken tx becomes readable: handled late (live opens are not allowed for late txs)
    h.unreadable.delete(broken);
    await f.poll();
    expect(handled.at(-1)).toEqual({ sig: broken, late: true });
    expect(f.state.retry).toHaveLength(0);
  });

  it("a tx that never becomes readable is reported after maxTries, and stops being retried", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const h = new FakeHistory();
    h.push(1);
    const unreadable: string[] = [];
    const f = new LeaderFeed(h.rpc(), LEADER, path.join(dir, "f.json"), async () => {}, { maxTries: 3, onUnreadable: (s) => unreadable.push(s) });
    await f.poll();
    h.push(3);
    h.unreadable.add(h.sigs[2]!.signature);
    for (let i = 0; i < 4; i++) await f.poll();
    expect(unreadable).toEqual([h.sigs[2]!.signature]);
    expect(f.state.retry).toHaveLength(0);
  });

  it("one old tx whose read keeps failing does not stop the newer ones (parked, retried late)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const h = new FakeHistory();
    h.push(1);
    const seen: Array<[string, boolean]> = [];
    const f = new LeaderFeed(h.rpc(), LEADER, path.join(dir, "f.json"), async (_tx, i) => { seen.push([i.signature, i.late]); }, { maxTries: 10 });
    await f.poll();
    h.push(2);
    const bad = h.sigs[1]!.signature, good = h.sigs[2]!.signature;
    h.throwOn.add(bad);
    for (let i = 0; i < 3; i++) await f.poll(); // three polls in a row, the oldest keeps failing
    expect(seen).toEqual([[good, false]]);
    expect(f.state.retry.map((r) => r.signature)).toEqual([bad]);
    h.throwOn.clear();
    await f.poll();
    expect(seen.at(-1)).toEqual([bad, true]);
  });

  it("a handler (decoder) error on one tx parks it instead of stopping the feed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const h = new FakeHistory();
    h.push(1);
    const seen: string[] = [];
    let bad = "";
    const f = new LeaderFeed(h.rpc(), LEADER, path.join(dir, "f.json"), async (_tx, i) => { if (i.signature === bad) throw new Error("decode failed"); seen.push(i.signature); }, {});
    await f.poll();
    h.push(4);
    bad = h.sigs[1]!.signature;
    await f.poll();
    expect(seen).toEqual(h.sigs.slice(2).map((x) => x.signature));
    expect(f.state.retry[0]).toMatchObject({ signature: bad, error: "handler: decode failed" });
  });

  it("three bad signatures in a row, then a healthy close: the three stay parked, the close is handled (also after a restart)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const file = path.join(dir, "f.json");
    const h = new FakeHistory();
    h.push(1);
    const seen: string[] = [];
    const mk = () => new LeaderFeed(h.rpc(), LEADER, file, async (_tx, i) => { seen.push(i.signature); }, { maxTries: 10 });
    await mk().poll();
    h.push(4);
    const bad = h.sigs.slice(1, 4).map((x) => x.signature), close = h.sigs[4]!.signature;
    for (const b of bad) h.throwOn.add(b);
    await mk().poll();
    expect(seen).toEqual([close]);
    expect(mk().state.retry.map((r) => r.signature)).toEqual(bad);
    await mk().poll(); // restart: still parked, nothing lost, close not repeated
    expect(seen).toEqual([close]);
    h.throwOn.clear();
    await mk().poll();
    expect(seen).toEqual([close, ...bad]);
  });

  it("partial outage (listing works, reads and the probe fail): the counter goes 1, 2, 3, the cursor stays, recovery resets it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const h = new FakeHistory();
    h.push(1);
    const seen: string[] = [];
    const f = new LeaderFeed(h.rpc(), LEADER, path.join(dir, "f.json"), async (_tx, i) => { seen.push(i.signature); }, {});
    await f.poll();
    const cursor = f.state.cursor;
    h.push(1); // a single new tx: no streak of three is ever reached
    h.partial = true;
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) { await expect(f.poll()).rejects.toBeInstanceOf(ProviderError); counts.push(f.providerErrors); }
    expect(counts).toEqual([1, 2, 3]);
    expect(f.state.cursor).toBe(cursor);
    expect(f.state.retry).toHaveLength(0);
    h.partial = false;
    await f.poll();
    expect(f.providerErrors).toBe(0);
    expect(seen).toEqual([h.sigs[1]!.signature]);
  });

  it("a provider outage (every read fails) stops the poll without parking or skipping anything", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const h = new FakeHistory();
    h.push(1);
    const seen: string[] = [];
    const f = new LeaderFeed(h.rpc(), LEADER, path.join(dir, "f.json"), async (_tx, i) => { seen.push(i.signature); }, {});
    await f.poll();
    const cursor = f.state.cursor;
    h.push(5);
    h.down = true;
    await expect(f.poll()).rejects.toBeInstanceOf(ProviderError);
    expect(f.state.cursor).toBe(cursor);
    expect(f.state.retry).toHaveLength(0);
    expect(f.providerErrors).toBe(1);
    h.down = false;
    await f.poll();
    expect(seen).toEqual(h.sigs.slice(1).map((x) => x.signature));
    expect(f.providerErrors).toBe(0);
  });

  it("more history than one poll may page: the cursor stays until the scan reaches it; after a restart the oldest close is still handled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const file = path.join(dir, "f.json");
    const h = new FakeHistory();
    h.push(1);
    const seen: string[] = [];
    const gaps: number[] = [];
    const mk = () => new LeaderFeed(h.rpc(), LEADER, file, async (_tx, i) => { seen.push(i.signature); }, { pageSize: 10, maxPages: 2, onGap: (n) => gaps.push(n) });
    await mk().poll();
    const cursor = mk().state.cursor;
    h.push(55); // the oldest of these is the leader's close
    const oldestClose = h.sigs[1]!.signature;
    await mk().poll(); // 20 of 55 collected, nothing handled, cursor unchanged
    expect(seen).toEqual([]);
    expect(mk().state.cursor).toBe(cursor);
    expect(gaps).toEqual([20]);
    for (let i = 0; i < 3; i++) await mk().poll(); // restarts in between (a new instance each time)
    expect(seen[0]).toBe(oldestClose);
    expect(seen).toEqual(h.sigs.slice(1).map((x) => x.signature));
  });
});

// synthetic decodes
const init = (position: string, pool: string, owner: string, name = "initialize_position2") =>
  ({ protocol: "dlmm", kind: "ix", name, accounts: { position, lb_pair: pool, owner, payer: owner }, args: { lower_bin_id: -5, width: 5 } }) as never;
const add = (position: string, pool: string, x: number, y: number) => ({ protocol: "dlmm", kind: "event", name: "AddLiquidity", data: { position, lb_pair: pool, amounts: [x, y], active_bin_id: 0 } }) as never;

describe("B4 strict open matching", () => {
  it("another owner's position is not an open of the leader", () => {
    expect(leaderEvents([init("P1", "POOL", "SomeoneElse"), add("P1", "POOL", 0, 1e9)], LEADER)).toEqual([]);
  });
  it("empty and two-sided opens are not SOL opens; funding of another position does not count", () => {
    const evs = leaderEvents([init("P1", "POOL", LEADER), init("P2", "POOL", LEADER), add("P2", "POOL", 500, 1e9), add("OTHER", "POOL", 0, 1e9)], LEADER);
    expect(evs.map((e) => e.kind === "open" && [e.position, e.side])).toEqual([["P1", "empty"], ["P2", "two_sided"]]);
    for (const e of evs) if (e.kind === "open") expect(liveOpenAllowed(e, 1000, 1001, false)).toBe(false);
  });
  it("every valid open of a tx is returned (not only the first)", () => {
    const evs = leaderEvents([init("P1", "POOL", LEADER), add("P1", "POOL", 0, 1e9), init("P2", "POOL2", LEADER), add("P2", "POOL2", 0, 2e9)], LEADER);
    expect(evs.filter((e) => e.kind === "open").map((e) => e.kind === "open" && [e.position, e.side])).toEqual([["P1", "sol"], ["P2", "sol"]]);
  });
  it("funding in another pool for the same position id is ignored", () => {
    const [e] = leaderEvents([init("P1", "POOL", LEADER), add("P1", "ELSEWHERE", 0, 1e9)], LEADER);
    expect(e).toMatchObject({ kind: "open", side: "empty" });
  });
  it("a live open needs a known, recent block time and an in-order tx", () => {
    const [e] = leaderEvents([init("P1", "POOL", LEADER), add("P1", "POOL", 0, 1e9)], LEADER) as never as [Parameters<typeof liveOpenAllowed>[0]];
    expect(liveOpenAllowed(e, 1000, 1010, false)).toBe(true);
    expect(liveOpenAllowed(e, undefined, 1010, false)).toBe(false); // age unknown
    expect(liveOpenAllowed(e, 1000, 1200, false)).toBe(false); // too old
    expect(liveOpenAllowed(e, 1000, 1010, true)).toBe(false); // late retry
  });
});

describe("B4 stale observations", () => {
  it("an RPC read at slot 98 after a WebSocket update at slot 101 is dropped", async () => {
    const gate = new SlotGate();
    expect(gate.accept("POOL", 101)).toBe(true); // WS
    const seen: Array<[string, number]> = [];
    const live = { pools: () => ["POOL"], onTick: (p: string, a: number) => seen.push([p, a]), checkIdle: async () => {} };
    await serviceTick({ book: { pools: () => [], onTick: () => [], checkExits: () => [] }, live, watcher: null, write: () => {}, gate, readPools: async () => new Map([["POOL", { activeId: 7, slot: 98 }]]) });
    expect(seen).toEqual([]);
    await serviceTick({ book: { pools: () => [], onTick: () => [], checkExits: () => [] }, live, watcher: null, write: () => {}, gate, readPools: async () => new Map([["POOL", { activeId: 8, slot: 102 }]]) });
    expect(seen).toEqual([["POOL", 8]]);
  });
  it("an observation without a slot cannot be ordered: dropped", () => {
    expect(new SlotGate().accept("POOL", undefined)).toBe(false);
  });
});

describe("service tick: housekeeping errors while the price read waits", () => {
  it("are not unhandled rejections and reach the loop", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      let release!: () => void;
      const slowRead = () => new Promise<Map<string, { activeId: number; slot?: number }>>((r) => (release = () => r(new Map([["POOL", { activeId: 1, slot: 5 }]]))));
      const live = { pools: () => ["POOL"], onTick: () => {}, checkIdle: async () => { throw new Error("ENOSPC: disk full"); } };
      const run = serviceTick({ book: { pools: () => [], onTick: () => [], checkExits: () => [] }, live, watcher: null, write: () => {}, readPools: slowRead });
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the housekeeping rejects while the read waits
      release();
      await expect(run).rejects.toThrow("ENOSPC: disk full");
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});


describe("several followed wallets (İlginç rotates two bot wallets at a time)", () => {
  const OTHER = "Other11111111111111111111111111111111111111";

  it("a state file of another wallet is not used: following starts from now, nothing old is replayed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const file = path.join(dir, "leader-feed.json");
    const old = new FakeHistory();
    old.push(3, "old");
    await new LeaderFeed(old.rpc(), OTHER, file, async () => {}).poll(); // the previous leader's cursor
    expect(JSON.parse(fs.readFileSync(file, "utf8")).leader).toBe(OTHER);

    const h = new FakeHistory();
    h.push(40, "new"); // the new wallet's history: none of it is "after" the old cursor
    const seen: string[] = [];
    const f = new LeaderFeed(h.rpc(), LEADER, file, async (_tx, i) => { seen.push(i.signature); });
    expect(f.discardedFrom).toBe(OTHER);
    expect(fs.existsSync(`${file}.${OTHER.slice(0, 8)}.bak`)).toBe(true);
    await f.poll(); // first poll: cursor = newest, nothing handled
    expect(seen).toEqual([]);
    h.push(2, "next");
    await f.poll();
    expect(seen).toEqual(["next40", "next41"]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).leader).toBe(LEADER);
  });

  it("an older state file without a wallet is used (the running pilot goes on from its cursor) and gets stamped", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const file = path.join(dir, "leader-feed.json");
    const h = new FakeHistory();
    h.push(5);
    fs.writeFileSync(file, JSON.stringify({ cursor: "tx2", seen: ["tx2"], retry: [] }));
    const seen: string[] = [];
    const f = new LeaderFeed(h.rpc(), LEADER, file, async (_tx, i) => { seen.push(i.signature); });
    expect(f.discardedFrom).toBeUndefined();
    await f.poll();
    expect(seen).toEqual(["tx3", "tx4"]);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).leader).toBe(LEADER);
  });

  it("state files: the first wallet keeps the old name, the others are named after the wallet", () => {
    expect(feedStateFile("/d", [LEADER, OTHER], 0)).toBe("/d/leader-feed.json");
    expect(feedStateFile("/d", [LEADER, OTHER], 1)).toBe("/d/leader-feed.Other111.json");
  });

  it("pollAll: a failing wallet does not stop the other from being read, but the round counts as failed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feed-"));
    const a = new FakeHistory(), b = new FakeHistory();
    a.push(1, "a"); b.push(1, "b");
    const seen: string[] = [];
    const fa = new LeaderFeed(a.rpc(), LEADER, path.join(dir, "a.json"), async (_tx, i) => { seen.push(i.signature); });
    const fb = new LeaderFeed(b.rpc(), OTHER, path.join(dir, "b.json"), async (_tx, i) => { seen.push(i.signature); });
    await pollAll([fa, fb]);
    a.push(1, "a"); b.push(1, "b");
    a.down = true;
    await expect(pollAll([fa, fb])).rejects.toBeInstanceOf(ProviderError);
    expect(seen).toEqual(["b1"]); // b was read although a failed first
    a.down = false;
    await pollAll([fa, fb]);
    expect(seen).toEqual(["b1", "a1"]);
  });
});
