// LP-Agent-style result of ONE position, from its own events (not wallet balances): everything
// that went in and out of the position, valued at the pool price of THAT moment
// (price(bin) = (1 + binStep/1e4)^bin lamports per raw token). No rent, no tx fees, no later sale.
//   pnl  = Σ out (withdrawn) − Σ in (deposited) + Σ fees     (each leg at its event's active bin)
//   %    = against the first deposit (the lot)
// Also prints the position's path: every rebalance with its active bin, so two positions in the
// same pool can be compared move by move.
//
//   node lp_style.mjs rpc <rpcUrl> <wallet> <position> <binStep>
//   node lp_style.mjs archive <recorder dir> <wallet> <position or its prefix> <binStep> <fromISO> <toISO>
import fs from "node:fs";
import path from "node:path";
import { gzLines } from "./gzlines.mjs";
import { decodeMeteoraTx } from "../../packages/core/dist/meteora/decode.js";

const [mode, src, wallet, position, bsArg, fromIso, toIso] = process.argv.slice(2);
const bs = Number(bsArg);
const px = (bin) => Math.pow(1 + bs / 1e4, bin);
const txs = [];
if (mode === "rpc") {
  const rpc = async (m, p) => { for (let i = 0; i < 10; i++) { const j = await fetch(src, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).catch(() => ({ error: 1 })); if (!j.error) return j.result; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); } throw new Error(m); };
  let before, sigs = [];
  for (;;) { const s = await rpc("getSignaturesForAddress", [position, { limit: 1000, ...(before ? { before } : {}) }]); sigs.push(...s); if (s.length < 1000) break; before = s.at(-1).signature; }
  for (const s of sigs.reverse()) if (!s.err) txs.push(await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]));
} else {
  const t0 = Date.parse(fromIso) / 1000, t1 = Date.parse(toIso) / 1000;
  const hourOf = (f) => { const h = f.split(".")[1]; return Date.parse(`${h.slice(0, 4)}-${h.slice(4, 6)}-${h.slice(6, 8)}T${h.slice(8, 10)}:00:00Z`) / 1000; };
  for (const f of fs.readdirSync(src).filter((f) => f.startsWith("tx.") && f.endsWith(".jsonl.gz")).filter((f) => hourOf(f) + 3600 > t0 && hourOf(f) < t1).sort())
    for await (const line of gzLines(path.join(src, f))) { try { const tx = JSON.parse(line); if (tx.blockTime >= t0 && tx.blockTime <= t1 && !tx.meta?.err && line.includes(position)) txs.push(tx); } catch {} }
  txs.sort((a, b) => a.slot - b.slot);
}
const B = (v) => Number(BigInt(String(v ?? 0)));
let inSol = 0, outSol = 0, fees = 0, lot = null, moves = 0;
const pathRows = [];
for (const tx of txs) {
  let dec = []; try { dec = decodeMeteoraTx(tx); } catch { continue; }
  for (const e of dec.filter((d) => d.kind === "event" && String(d.data.position).startsWith(position))) {
    const d = e.data, p = d.active_bin_id !== undefined ? px(Number(d.active_bin_id)) : null;
    if (p === null) continue;
    if (e.name === "AddLiquidity") { const v = B(d.amounts[1]) + B(d.amounts[0]) * p; inSol += v; lot ??= v; }
    else if (e.name === "RemoveLiquidity") outSol += B(d.amounts[1]) + B(d.amounts[0]) * p;
    else if (e.name === "Rebalancing") {
      const vin = B(d.y_added_amount) + B(d.x_added_amount) * p, vout = B(d.y_withdrawn_amount) + B(d.x_withdrawn_amount) * p;
      inSol += vin; outSol += vout; fees += B(d.y_fee_amount) + B(d.x_fee_amount) * p; lot ??= vin; moves++;
      pathRows.push(`${new Date(tx.blockTime * 1000).toISOString().slice(11, 19)} slot ${tx.slot} active ${d.active_bin_id} ${d.old_min_id}..${d.old_max_id} → ${d.new_min_id}..${d.new_max_id}`);
    } else if (e.name === "ClaimFee" || e.name === "ClaimFee2") fees += B(d.fee_y) + B(d.fee_x) * p;
  }
}
const pnl = outSol - inSol + fees;
console.log(`position ${position.slice(0, 8)} (${wallet.slice(0, 4)}…)  txs ${txs.length}  rebalances ${moves}  lot ${(lot / 1e9).toFixed(4)} SOL`);
console.log(`  fees ${(fees / 1e9).toFixed(5)} SOL = ${((fees / lot) * 100).toFixed(1)}% · result incl. fees ${(pnl / 1e9).toFixed(5)} SOL = ${((pnl / lot) * 100).toFixed(1)}% · without fees ${(((pnl - fees) / lot) * 100).toFixed(1)}%`);
if (process.env.PATH_OUT) fs.writeFileSync(process.env.PATH_OUT, pathRows.join("\n") + "\n");
