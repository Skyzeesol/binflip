import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LeaderDiscovery, engineShape, fundingTransfers, walletToDrop, type FoundLeader, type ParsedTx, type SigInfo } from "../src/leaderDiscovery.js";

const FUNDER = "GcEZcxtJFj2yBHmc912ThoeEXTy1fzeSizRz8NPQqUr4";
const T0 = 1_797_000_000;
const transfer = (source: string, destination: string, sol: number) => ({ program: "system", programId: "11111111111111111111111111111111", parsed: { type: "transfer", info: { source, destination, lamports: Math.round(sol * 1e9) } } });
const ptx = (ixs: unknown[], inner: unknown[] = [], t = T0, err: unknown = null): ParsedTx => ({ blockTime: t, meta: { err, innerInstructions: inner.length ? [{ instructions: inner as never }] : [] }, transaction: { message: { instructions: ixs as never } } });

/** A tiny chain: per-address signature lists (newest first) and parsed txs. */
function chain() {
  const sigs = new Map<string, SigInfo[]>();
  const txs = new Map<string, ParsedTx | null>();
  const add = (addrs: string[], sig: string, tx: ParsedTx | null, blockTime = T0) => {
    for (const a of addrs) sigs.set(a, [{ signature: sig, blockTime }, ...(sigs.get(a) ?? [])]);
    txs.set(sig, tx);
  };
  const rpc = {
    calls: 0,
    async getSignaturesForAddress(a: string, o: { limit?: number; until?: string; before?: string }) {
      let l = sigs.get(a) ?? [];
      if (o.before) l = l.slice(l.findIndex((s) => s.signature === o.before) + 1);
      if (o.until) { const i = l.findIndex((s) => s.signature === o.until); if (i >= 0) l = l.slice(0, i); }
      return l.slice(0, o.limit ?? 1000);
    },
    async getParsedTransaction(sig: string) { rpc.calls++; return txs.get(sig) ?? null; },
  };
  return { sigs, txs, add, rpc };
}

function setup(followed: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "disc-"));
  const c = chain();
  const found: FoundLeader[] = [];
  const records: Array<Record<string, unknown>> = [];
  const fol = new Set(followed);
  const make = () => new LeaderDiscovery(c.rpc, { funders: [FUNDER], minLamports: 0.5e9, stateFile: path.join(dir, "d.json") }, async (l) => { found.push(l); fol.add(l.dest); }, (w) => fol.has(w), (_k, o) => records.push(o));
  return { dir, c, found, records, make, fol };
}

describe("fundingTransfers", () => {
  it("SOL from a funding wallet at or above the minimum, top level and inner; failed txs ignored", () => {
    const tx = ptx([transfer(FUNDER, "NEW1", 30), transfer(FUNDER, "DUST", 0.1), transfer("OTHER", "NEW2", 50)], [transfer(FUNDER, "NEW3", 0.5)]);
    expect(fundingTransfers(tx, "s", new Set([FUNDER]), 0.5e9).map((f) => [f.dest, f.lamports])).toEqual([["NEW1", 30e9], ["NEW3", 0.5e9]]);
    expect(fundingTransfers(ptx([transfer(FUNDER, "NEW1", 30)], [], T0, { e: 1 }), "s", new Set([FUNDER]), 0.5e9)).toEqual([]);
  });

  it("engine shape: round(100 / bin step) bins", () => {
    expect([engineShape(20, 5), engineShape(1, 100), engineShape(4, 25), engineShape(1, 250), engineShape(10, 5)]).toEqual([true, true, true, true, false]);
  });
});

describe("LeaderDiscovery", () => {
  it("first poll starts from now (no replay of past fundings)", async () => {
    const s = setup();
    s.c.add([FUNDER, "OLDBOT"], "f0", ptx([transfer(FUNDER, "OLDBOT", 100)]));
    const d = s.make();
    await d.poll();
    expect(s.found).toEqual([]);
    expect(d.state.cursors[FUNDER]).toBe("f0");
    expect(s.c.rpc.calls).toBe(0);
  });

  it("a fresh wallet funded after the cursor is followed from its funding signature; state survives a restart", async () => {
    const s = setup(["CURRENT"]);
    s.c.add([FUNDER], "f0", ptx([]));
    const d = s.make();
    await d.poll();
    s.c.add([FUNDER, "NEWBOT"], "f1", ptx([transfer(FUNDER, "NEWBOT", 24)], [], T0 + 60), T0 + 60);
    await d.poll();
    expect(s.found.map((f) => [f.dest, f.sig, f.lamports])).toEqual([["NEWBOT", "f1", 24e9]]);
    expect(s.records.map((r) => r.kind)).toEqual(["leader_found"]);
    const again = s.make();
    expect(again.foundWallets.map((f) => f.dest)).toEqual(["NEWBOT"]);
    expect(again.state.cursors[FUNDER]).toBe("f1");
    again.markDropped("NEWBOT", T0 + 999);
    expect(s.make().foundWallets).toEqual([]);
  });

  it("not followed: a wallet with older history, a top-up of a followed wallet, dust, the funder itself", async () => {
    const s = setup(["CURRENT"]);
    s.c.add([FUNDER], "f0", ptx([]));
    s.c.add(["EXCHANGE"], "old", ptx([]), T0 - 30 * 86400); // a month-old wallet
    const d = s.make();
    await d.poll();
    s.c.add([FUNDER, "EXCHANGE"], "f1", ptx([transfer(FUNDER, "EXCHANGE", 40)]));
    s.c.add([FUNDER, "CURRENT"], "f2", ptx([transfer(FUNDER, "CURRENT", 10)]));
    s.c.add([FUNDER, "TINY"], "f3", ptx([transfer(FUNDER, "TINY", 0.2)]));
    await d.poll();
    expect(s.found).toEqual([]);
    expect(s.records).toEqual([expect.objectContaining({ kind: "funding_rejected", dest: "EXCHANGE", why: "has_older_history" })]);
    // the rejected wallet is not checked again on its next transfer
    s.c.add([FUNDER, "EXCHANGE"], "f4", ptx([transfer(FUNDER, "EXCHANGE", 40)]));
    await d.poll();
    expect(s.records).toHaveLength(1);
    expect(d.state.cursors[FUNDER]).toBe("f4");
  });

  it("an unreadable funding tx stops that poll before it; it is handled on the next poll", async () => {
    const s = setup();
    s.c.add([FUNDER], "f0", ptx([]));
    const d = s.make();
    await d.poll();
    s.c.add([FUNDER, "NEWBOT"], "f1", null); // not readable yet
    await d.poll();
    expect(s.found).toEqual([]);
    expect(d.state.cursors[FUNDER]).toBe("f0");
    s.c.txs.set("f1", ptx([transfer(FUNDER, "NEWBOT", 24)]));
    await d.poll();
    expect(s.found.map((f) => f.dest)).toEqual(["NEWBOT"]);
  });

  it("if following fails, the funding is retried (cursor not advanced)", async () => {
    const s = setup();
    s.c.add([FUNDER], "f0", ptx([]));
    let fail = true;
    const d = new LeaderDiscovery(s.c.rpc, { funders: [FUNDER], minLamports: 0.5e9, stateFile: path.join(s.dir, "d.json") }, async (l) => { if (fail) throw new Error("boom"); s.found.push(l); }, () => false);
    await d.poll();
    s.c.add([FUNDER, "NEWBOT"], "f1", ptx([transfer(FUNDER, "NEWBOT", 24)]));
    await expect(d.poll()).rejects.toThrow("boom");
    expect(d.state.cursors[FUNDER]).toBe("f0");
    fail = false;
    await d.poll();
    expect(s.found.map((f) => f.dest)).toEqual(["NEWBOT"]);
  });

  it("freshness looks only at history before the funding: a busy new wallet is fresh, an old quiet one is not", async () => {
    const s = setup();
    const d = s.make();
    s.c.add(["BUSY"], "fund", ptx([]), T0);
    for (let i = 0; i < 3000; i++) s.c.add(["BUSY"], `b${i}`, ptx([]), T0 + 10 + i); // thousands of txs after funding
    expect(await d.fresh("BUSY", T0, "fund")).toEqual({ ok: true });
    s.c.add(["QUIET"], "q0", ptx([]), T0 - 86400);
    s.c.add(["QUIET"], "fundq", ptx([]), T0);
    expect(await d.fresh("QUIET", T0, "fundq")).toEqual({ ok: false, why: "has_older_history" });
    s.c.add(["PREP"], "p0", ptx([]), T0 - 600); // a setup tx 10 min before the funding: still fresh
    s.c.add(["PREP"], "fundp", ptx([]), T0);
    expect(await d.fresh("PREP", T0, "fundp")).toEqual({ ok: true });
  });
});

describe("walletToDrop", () => {
  it("the least recently opening wallet that we hold no copy of; never a kept one", () => {
    const last = new Map([["A", 100], ["B", 50], ["C", 300]]);
    const added = new Map([["D", 400]]);
    expect(walletToDrop(["A", "B", "C", "D"], last, added, () => false, new Set(["D"]))).toBe("B");
    expect(walletToDrop(["A", "B", "C", "D"], last, added, (w) => w === "B", new Set(["D"]))).toBe("A");
    expect(walletToDrop(["A", "D"], last, added, (w) => w === "A", new Set(["D"]))).toBeNull();
  });
});
