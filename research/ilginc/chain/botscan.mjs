// Usage: node botscan.mjs <wallet> <sinceIso> <out.json>
// Decodes every tx of the pilot wallet since <sinceIso>: Meteora ix names, events (position, pool), errors, fee, CU.
// Needs packages/core built (pnpm -F @binflip/core build).
import fs from "node:fs";
import { rpc, rpcHost, signaturesSince, pool } from "./rpc.mjs";

const { decodeMeteoraTx } = await import(new URL("../../../packages/core/dist/meteora/decode.js", import.meta.url));
const [wallet, sinceIso, out] = process.argv.slice(2);
if (!out) throw new Error("usage: botscan.mjs <wallet> <sinceIso> <out.json>");
console.error("rpc", rpcHost());
const sigs = await signaturesSince(wallet, Date.parse(sinceIso) / 1000);
console.error("sigs", sigs.length, "errs", sigs.filter((s) => s.err).length);
const res = new Array(sigs.length);
await pool(sigs, 4, async (s, i) => {
  const tx = await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  let dec = [];
  try {
    dec = decodeMeteoraTx(tx);
  } catch {}
  const ix = dec.filter((d) => d.kind === "ix" && d.innerIndex === null).map((d) => d.name);
  const evs = dec.filter((d) => d.kind === "event").map((e) => ({ name: e.name, position: String(e.data.position ?? ""), pool: String(e.data.lb_pair ?? "") }));
  const logs = s.err ? (tx?.meta?.logMessages ?? []).filter((l) => /rror|failed|exceeded/i.test(l)).slice(-3) : [];
  const pools = [...new Set(dec.filter((d) => d.kind === "ix" && d.accounts?.lb_pair).map((d) => d.accounts.lb_pair))];
  res[i] = { sig: s.signature, t: s.blockTime, err: s.err ? JSON.stringify(s.err) : null, ix, evs, logs, pools, fee: tx?.meta?.fee ?? 0, cu: tx?.meta?.computeUnitsConsumed ?? 0 };
  if (i % 100 === 0) console.error(i);
});
fs.writeFileSync(out, JSON.stringify(res));
console.error("wrote", out, res.length);
