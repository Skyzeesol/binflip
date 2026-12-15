// Per-copy results (SOL in and out over all of a position's transactions), the loss limit built on
// them, and the bounded wait of the leader feed on a close. Simulated chain only: nothing is sent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PublicKey } from "@solana/web3.js";
import { LiveMm, waitAtMost } from "../src/live.js";
import { FakeChain, OWNER } from "./fakeChain.js";

const LOT = 100_000_000n;
const flush = async (n = 20) => { for (let i = 0; i < n; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const nowSec = () => Math.floor(Date.now() / 1000);

function make(c: FakeChain, extra: { maxLossLamports?: bigint; dir?: string } = {}) {
  const dir = extra.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "mmres-"));
  const records: Array<Record<string, unknown>> = [];
  const opts = {
    lotLamports: LOT, maxPositions: 3, reserveLamports: 150_000_000n, slippageBins: 0, priorityMicroLamports: 0, settleEveryMs: 0,
    stateFile: path.join(dir, "state.json"), killFile: path.join(dir, "STOP"), closeAllFile: path.join(dir, "CLOSE_ALL"), sellFile: path.join(dir, "SELL.json"),
    maxLossLamports: extra.maxLossLamports,
  };
  const mm = new LiveMm(c.builder() as never, c.sender() as never, new PublicKey(OWNER), opts, { info() {}, warn() {}, error() {}, debug() {} } as never, (_k, obj) => records.push(obj));
  (mm as unknown as { jupiter: unknown }).jupiter = c.jupiter();
  const ours = () => [...(mm as unknown as { ours: Map<string, { position: string; range: { lower: number; upper: number } }> }).ours.values()];
  const result = () => records.filter((r) => r.kind === "position_result");
  return { mm, records, ours, result, dir, opts, kinds: () => records.map((r) => r.kind) };
}

/** Open, close with the leader, let the sale and the result pass run. */
async function roundTrip(m: ReturnType<typeof make>, lp = "L1", pool = "P") {
  await m.mm.onLeaderOpen({ leaderPosition: lp, pool, t: nowSec() });
  await m.mm.onLeaderClose(lp);
  await flush();
  for (let i = 0; i < 3; i++) { await m.mm.checkIdle(nowSec() + 3600); await flush(); }
}

describe("position result", () => {
  it("open → close → sale: the result is the wallet's SOL change over the copy's transactions", async () => {
    const c = new FakeChain();
    const m = make(c);
    const before = c.sol;
    await roundTrip(m);
    const r = m.result();
    expect(r).toHaveLength(1);
    // fake: the open takes lot + 0.06 SOL, the close gives the lot back, the sale 1000 lamports
    expect(r[0]).toMatchObject({ complete: true, netLamports: (-60_000_000n + 1000n).toString(), txs: 3, read: 3, missing: 0, unsold: "0", lotLamports: LOT.toString() });
    expect(BigInt(r[0]!.netLamports as string)).toBe(c.sol - before);
    expect(m.mm.status()).toMatchObject({ realizedLamports: (-60_000_000n + 1000n).toString(), realizedPositions: 1, resultsPending: 0 });
  });

  it("a move that landed with an error is in the result (it paid its fee)", async () => {
    const c = new FakeChain();
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: nowSec() });
    const p = m.ours()[0]!;
    c.behaviours.rebalance.push("fail");
    c.active.set("P", p.range.upper + 5);
    m.mm.onTick("P", p.range.upper + 5);
    await flush();
    await m.mm.checkIdle(nowSec()); // settles the failed move
    await m.mm.onLeaderClose("L1");
    await flush();
    for (let i = 0; i < 3; i++) { await m.mm.checkIdle(nowSec() + 3600); await flush(); }
    expect(m.result()[0]).toMatchObject({ complete: true, txs: 4, read: 4 });
  });

  it("a position restored from an older state file (no open signatures) is reported but not counted", async () => {
    const c = new FakeChain();
    const first = make(c);
    await first.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: nowSec() });
    const st = JSON.parse(fs.readFileSync(first.opts.stateFile, "utf8"));
    for (const p of st.positions) delete p.openSigs; // as written before this field existed
    fs.writeFileSync(first.opts.stateFile, JSON.stringify(st));
    const m = make(c, { dir: first.dir });
    await m.mm.onLeaderClose("L1");
    await flush();
    for (let i = 0; i < 3; i++) { await m.mm.checkIdle(nowSec() + 3600); await flush(); }
    expect(m.result()[0]).toMatchObject({ complete: false, why: "open_unknown" });
    expect(m.mm.status()).toMatchObject({ realizedLamports: "0", realizedPositions: 0 });
  });

  it("a pending result survives a restart", async () => {
    const c = new FakeChain();
    const first = make(c);
    await first.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: nowSec() });
    await first.mm.onLeaderClose("L1");
    await flush();
    await first.mm.checkIdle(nowSec() + 3600); // sale done; its result may or may not have been read
    const st = JSON.parse(fs.readFileSync(first.opts.stateFile, "utf8"));
    const counted = first.result().length;
    const m = make(c, { dir: first.dir });
    for (let i = 0; i < 3; i++) { await m.mm.checkIdle(nowSec() + 3600); await flush(); }
    expect(counted + m.result().length).toBe(1);
    expect(st.results.length + counted).toBe(1);
    expect(m.mm.status()).toMatchObject({ realizedPositions: 1 });
  });
});

describe("loss limit", () => {
  it("writes the kill file when the realized net falls below the limit; new opens stop, closes go on", async () => {
    const c = new FakeChain();
    const m = make(c, { maxLossLamports: 100_000_000n }); // 0.1 SOL; each fake copy loses ~0.06
    await m.mm.onLeaderOpen({ leaderPosition: "L2", pool: "Q", t: nowSec() }); // stays open
    await roundTrip(m, "L1", "P");
    expect(fs.existsSync(m.opts.killFile)).toBe(false);
    await roundTrip(m, "L3", "R");
    expect(m.kinds()).toContain("loss_limit_hit");
    expect(JSON.parse(fs.readFileSync(m.opts.killFile, "utf8"))).toMatchObject({ reason: "loss_limit" });
    await m.mm.onLeaderOpen({ leaderPosition: "L4", pool: "S", t: nowSec() });
    expect(m.records.find((r) => r.leaderPosition === "L4")).toMatchObject({ kind: "open_skipped", reason: "kill_file" });
    await m.mm.onLeaderClose("L2"); // the open copy still closes with its leader
    await flush();
    expect(m.kinds()).toContain("close");
    expect(m.ours()).toHaveLength(0);
  });

  it("removing the kill file resumes with a fresh budget", async () => {
    const c = new FakeChain();
    const m = make(c, { maxLossLamports: 50_000_000n });
    await roundTrip(m, "L1", "P");
    expect(fs.existsSync(m.opts.killFile)).toBe(true);
    fs.unlinkSync(m.opts.killFile);
    await m.mm.checkIdle(nowSec());
    expect(m.kinds()).toContain("loss_budget_reset");
    expect(m.mm.status()).toMatchObject({ sinceResumeLamports: "0" });
    await m.mm.onLeaderOpen({ leaderPosition: "L2", pool: "Q", t: nowSec() });
    expect(m.ours()).toHaveLength(1);
  });

  it("off by default: losses are counted, nothing is stopped", async () => {
    const c = new FakeChain();
    const m = make(c);
    await roundTrip(m, "L1", "P");
    await roundTrip(m, "L2", "Q");
    expect(fs.existsSync(m.opts.killFile)).toBe(false);
    expect(m.mm.status()).toMatchObject({ realizedPositions: 2 });
  });
});

describe("leader feed and closes", () => {
  it("the close intent is on disk before onLeaderClose's first await; the feed waits only briefly", async () => {
    const c = new FakeChain();
    const m = make(c);
    await m.mm.onLeaderOpen({ leaderPosition: "L1", pool: "P", t: nowSec() });
    c.behaviours.close.push("hang"); // the close never finishes (stuck RPC)
    const closing = m.mm.onLeaderClose("L1");
    const st = JSON.parse(fs.readFileSync(m.opts.stateFile, "utf8"));
    expect(st.positions[0]).toMatchObject({ closeRequested: true, closeReason: "leader_closed" });
    const t0 = Date.now();
    expect(await waitAtMost(closing, 50)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("waitAtMost: true when the work settles in time, also when it fails", async () => {
    expect(await waitAtMost(Promise.resolve(1), 1000)).toBe(true);
    expect(await waitAtMost(Promise.reject(new Error("x")), 1000)).toBe(true);
  });
});

describe("results report", () => {
  it("sums complete results by day; incomplete ones are only counted", async () => {
    const { summarize, readResults } = await import("../src/results.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmrep-"));
    const day = Date.UTC(2026, 11, 15) / 1000;
    const row = (net: bigint, extra: Record<string, unknown> = {}) => JSON.stringify({
      kind: "position_result", complete: true, closedAt: day + 3600, holdSec: 1800, moves: 6, lotLamports: "100000000",
      netLamports: net.toString(), netExRentLamports: (net + 2_000_000n).toString(), feeLamports: "20000", unsold: "0", ...extra,
    });
    fs.writeFileSync(path.join(dir, "live.2026-12-15.jsonl"), [row(-3_000_000n), row(1_000_000n), row(-50_000_000n, { complete: false }), '{"kind":"open"}', "{torn"].join("\n"));
    const rows = readResults(dir, 3, Date.UTC(2026, 11, 16));
    expect(rows).toHaveLength(3);
    const [s] = summarize(rows, () => "all");
    expect(s).toMatchObject({ copies: 2, incomplete: 1, wins: 1, avgHoldMin: 30, avgMoves: 6, withUnsold: 0 });
    expect(s!.netSol).toBeCloseTo(-0.002, 9);
    expect(s!.netExRentSol).toBeCloseTo(0.002, 9);
    expect(s!.perLotPct).toBeCloseTo(1, 9);
  });
});
