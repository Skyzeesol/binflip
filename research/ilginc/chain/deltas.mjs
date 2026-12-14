// Usage: node deltas.mjs <wallet> <bot_all.json> <deltas_all.json>
// Per-tx wallet SOL / token deltas, rent created (new accounts) and rent returned (closed accounts).
// Resumable: signatures already in <deltas_all.json> are skipped.
import fs from "node:fs";
import { rpc, rpcHost, pool } from "./rpc.mjs";

const [wallet, inp, out] = process.argv.slice(2);
if (!out) throw new Error("usage: deltas.mjs <wallet> <bot_all.json> <deltas_all.json>");
console.error("rpc", rpcHost());
const rows = JSON.parse(fs.readFileSync(inp));
const done = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out)) : {};
const save = () => fs.writeFileSync(out, JSON.stringify(done));
let n = 0;
await pool(
  rows.filter((s) => !done[s.sig]),
  4,
  async (s) => {
    const tx = await rpc("getTransaction", [s.sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
    const keys = tx.transaction.message.accountKeys.map((a) => a.pubkey ?? a);
    const wi = keys.indexOf(wallet);
    const tok = {};
    for (const b of tx.meta.preTokenBalances ?? []) if (b.owner === wallet) tok[b.mint] = (tok[b.mint] ?? 0n) - BigInt(b.uiTokenAmount.amount);
    for (const b of tx.meta.postTokenBalances ?? []) if (b.owner === wallet) tok[b.mint] = (tok[b.mint] ?? 0n) + BigInt(b.uiTokenAmount.amount);
    let newRent = 0;
    let closedBack = 0;
    keys.forEach((kk, j) => {
      const pre = tx.meta.preBalances[j];
      const post = tx.meta.postBalances[j];
      if (kk === wallet) return;
      if (pre === 0 && post > 0) newRent += post;
      if (pre > 0 && post === 0) closedBack += pre;
    });
    const dec = Object.fromEntries((tx.meta.postTokenBalances ?? []).concat(tx.meta.preTokenBalances ?? []).map((b) => [b.mint, b.uiTokenAmount.decimals]));
    done[s.sig] = {
      sol: wi >= 0 ? tx.meta.postBalances[wi] - tx.meta.preBalances[wi] : 0,
      fee: tx.meta.fee,
      tok: Object.fromEntries(Object.entries(tok).filter(([, v]) => v !== 0n).map(([m, v]) => [m, v.toString()])),
      dec,
      newRent,
      closedBack,
    };
    if (++n % 100 === 0) {
      save();
      console.error(n);
    }
  },
);
save();
console.error("done", Object.keys(done).length);
