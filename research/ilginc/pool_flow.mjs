// Minute-by-minute swap flow of a DLMM pool around a moment: every tx of the pool from chain,
// decoded Swap events -> per minute: swaps, SOL volume, buys/sells (token bought = SOL in), price bin.
import { decodeMeteoraTx } from "../../packages/core/dist/meteora/decode.js";
const RPC = process.env.RPC ?? "https://api.mainnet-beta.solana.com";
const rpc = async (m, p) => { for (let i = 0; i < 12; i++) { const j = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).catch(() => ({ error: 1 })); if (!j.error && j.result !== undefined) return j.result; await new Promise((r) => setTimeout(r, 1200 * (i + 1))); } throw new Error(m); };
const [pool, atIso, beforeMin = "60", afterMin = "20", leader = "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU"] = process.argv.slice(2);
const at = Date.parse(atIso) / 1000, t0 = at - Number(beforeMin) * 60, t1 = at + Number(afterMin) * 60;
let before, sigs = [];
for (;;) { const s = await rpc("getSignaturesForAddress", [pool, { limit: 1000, ...(before ? { before } : {}) }]); sigs.push(...s); before = s.at(-1)?.signature; if (s.length < 1000 || s.at(-1).blockTime < t0) break; }
sigs = sigs.filter((s) => !s.err && s.blockTime >= t0 && s.blockTime <= t1).reverse();
const per = new Map();
const traders = new Map();
let done = 0;
const work = [...sigs];
async function worker() {
  for (;;) {
    const s = work.shift(); if (!s) return;
    let tx; try { tx = await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]); } catch { continue; }
    let dec = []; try { dec = decodeMeteoraTx(tx); } catch { continue; }
    const m = Math.floor((s.blockTime - at) / 60);
    const r = per.get(m) ?? { swaps: 0, solIn: 0, solOut: 0, buys: 0, sells: 0, binLo: 1e9, binHi: -1e9, lastBin: null, leader: [], wallets: new Set() };
    for (const e of dec.filter((d) => d.kind === "event")) {
      const d = e.data;
      if (e.name === "Swap" && String(d.lb_pair) === pool) {
        r.swaps++;
        const forY = !!d.swap_for_y; // token -> SOL = sell
        const ain = Number(d.amount_in), aout = Number(d.amount_out);
        if (forY) { r.sells++; r.solOut += aout / 1e9; } else { r.buys++; r.solIn += ain / 1e9; }
        r.binLo = Math.min(r.binLo, Number(d.start_bin_id), Number(d.end_bin_id)); r.binHi = Math.max(r.binHi, Number(d.start_bin_id), Number(d.end_bin_id));
        r.lastBin = Number(d.end_bin_id);
        r.wallets.add(String(d.from));
      }
      if (String(d.owner ?? d.from ?? "") === leader && (e.name === "PositionCreate" || e.name === "AddLiquidity" || e.name === "Rebalancing")) r.leader.push(e.name);
    }
    per.set(m, r); done++;
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
console.log(`pool ${pool} at ${atIso}: ${sigs.length} txs in [-${beforeMin}, +${afterMin}] min`);
console.log("min  swaps  buySOL  sellSOL  wallets  bins            leader");
for (const m of [...per.keys()].sort((a, b) => a - b)) {
  const r = per.get(m);
  console.log(`${String(m).padStart(4)} ${String(r.swaps).padStart(6)} ${r.solIn.toFixed(3).padStart(7)} ${r.solOut.toFixed(3).padStart(8)} ${String(r.wallets.size).padStart(8)}  ${r.swaps ? `${r.binLo}..${r.binHi}→${r.lastBin}` : ""}`.padEnd(60) + " " + [...new Set(r.leader)].join(","));
}
