// Live check of the bin-level fee engine (packages/core/src/mm/binFee.ts) on REAL open positions.
//
//  1. Decode: unclaimed fees computed from the position account + bin counters, against Meteora's
//     own `unclaimedFeesSol` for the same position (datapi /portfolio/open).
//  2. Virtual twin: at the start, put a virtual position with the real position's per-bin amounts
//     into the same bins; poll every POLL seconds; the twin's fees (vUpdate, diluted) should track
//     the real position's fee increase while the real one does not move. A move resets the twin.
//
//   [TWIN_SCALE=70] node fee_engine_check.mjs <owner wallet> [minutes=10] [pollSec=5]
// RPC from RPC_URL (default public mainnet). Read-only.
import {
  decodePosition, decodeBinArray, binArrayAddress, binArraysFor, realUnclaimedFees, realAmounts,
  newVirtualLp, vDeposit, vUpdate, decodeLbPair,
} from "../../packages/core/dist/index.js";

const RPC = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const [owner, minArg, pollArg] = process.argv.slice(2);
const MIN = Number(minArg ?? 10), POLL = Number(pollArg ?? 5);
// TWIN_SCALE=k puts 1/k of the real amounts in the twin and multiplies its fees by k: with k ≈ lot ratio
// (7 SOL → 0.1 SOL: 70) the twin is as small as our lot and the dilution term is what it would be for us.
const K = BigInt(process.env.TWIN_SCALE ?? 1);
const rpc = async (m, p) => { for (let i = 0; i < 12; i++) { const j = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).catch(() => ({})); if (j.result !== undefined) return j.result; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); } throw new Error(m); };
const getMany = async (keys) => { const out = []; for (let i = 0; i < keys.length; i += 100) out.push(...(await rpc("getMultipleAccounts", [keys.slice(i, i + 100), { encoding: "base64", commitment: "confirmed" }])).value); return out; };
const buf = (a) => Buffer.from(a.data[0], "base64");

const open = await fetch(`https://dlmm.datapi.meteora.ag/portfolio/open?user=${owner}`, { headers: { "user-agent": "research" } }).then((r) => r.json());
const positions = [];
for (const pl of open.pools ?? []) for (const lp of pl.listPositions ?? []) positions.push({ address: typeof lp === "string" ? lp : lp.address ?? lp.position, pool: pl.poolAddress, name: pl.tokenX, metUncSol: Number(pl.unclaimedFeesSol), nPos: pl.listPositions.length });

async function read(p) {
  const [pa, la] = await getMany([p.address, p.pool]);
  if (!pa) return null;
  const pos = decodePosition(buf(pa));
  const lb = decodeLbPair(buf(la));
  const idx = binArraysFor(pos.lower - 2, pos.upper + 2);
  const bins = new Map();
  for (const a of await getMany(idx.map((i) => binArrayAddress(p.pool, i)))) if (a) decodeBinArray(buf(a), bins);
  return { pos, lb, bins };
}
const priceOf = (bins, active) => bins.get(active)?.price ?? 0n;
const sol = (x, y, price) => (Number(y) + Number((x * price) >> 64n)) / 1e9;

console.log(`== 1. decode check (${positions.length} open positions of ${owner.slice(0, 6)}…)`);
const states = [];
for (const p of positions) {
  const s = await read(p);
  if (!s) { console.log(p.name, "position not found"); continue; }
  const f = realUnclaimedFees(s.pos, s.bins);
  const a = realAmounts(s.pos, s.bins);
  const ours = sol(f.x, f.y, priceOf(s.bins, s.lb.activeId));
  console.log(`${p.name.padEnd(8)} ${p.address.slice(0, 6)} range ${s.pos.lower}..${s.pos.upper} active ${s.lb.activeId}  value ${sol(a.x, a.y, priceOf(s.bins, s.lb.activeId)).toFixed(5)} SOL  unclaimed ours ${ours.toFixed(6)} vs Meteora ${p.nPos === 1 ? p.metUncSol.toFixed(6) : "(pool has several)"} SOL`);
  states.push({ p, s });
}

console.log(`\n== 2. virtual twin, ${MIN} min, poll ${POLL}s`);
const twins = states.map(({ p, s }) => {
  const mk = (st) => {
    const v = newVirtualLp(st.lb.binStep);
    for (const e of st.pos.bins) {
      const b = st.bins.get(e.bin);
      if (!b || b.supply === 0n || e.shares === 0n) continue;
      vDeposit(v, st.bins, e.bin, (e.shares * b.x) / b.supply / K, (e.shares * b.y) / b.supply / K);
    }
    return { v, f0: realUnclaimedFees(st.pos, st.bins), key: `${st.pos.lower}:${st.pos.upper}:${st.pos.bins.map((b) => b.shares).join(",")}` };
  };
  return { p, cur: mk(s), mk, done: [] };
});
const end = Date.now() + MIN * 60_000;
while (Date.now() < end) {
  await new Promise((r) => setTimeout(r, POLL * 1000));
  for (const t of twins) {
    const s = await read(t.p).catch(() => null);
    if (!s) continue;
    const key = `${s.pos.lower}:${s.pos.upper}:${s.pos.bins.map((b) => b.shares).join(",")}`;
    const price = priceOf(s.bins, s.lb.activeId);
    if (key !== t.cur.key) {
      // the real position moved / claimed: close this segment and start a new twin
      t.done.push(t.cur.last);
      t.cur = t.mk(s);
      continue;
    }
    vUpdate(t.cur.v, s.bins, s.lb.activeId);
    const f = realUnclaimedFees(s.pos, s.bins);
    t.cur.last = { real: sol(f.x - t.cur.f0.x, f.y - t.cur.f0.y, price), twin: sol((t.cur.v.feeXq * K) >> 128n, (t.cur.v.feeYq * K) >> 128n, price) };
  }
}
let R = 0, T = 0;
for (const t of twins) {
  const segs = [...t.done, t.cur.last].filter(Boolean);
  const real = segs.reduce((a, x) => a + x.real, 0), twin = segs.reduce((a, x) => a + x.twin, 0);
  R += real; T += twin;
  console.log(`${t.p.name.padEnd(8)} segments ${segs.length}  real fee +${real.toFixed(6)}  twin +${twin.toFixed(6)} SOL  ratio ${real > 0 ? (twin / real).toFixed(3) : "-"}`);
}
console.log(`TOTAL real +${R.toFixed(6)} twin +${T.toFixed(6)} ratio ${R > 0 ? (T / R).toFixed(3) : "-"}`);
