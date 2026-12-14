// Usage: node leader_lag.mjs <bot_all.json> <sinceIso> <label=address[,label=address...]> <out pairs_<label>.json>
// Matches each pilot open since <sinceIso> to the leader open in the same pool up to 120 s earlier.
// Output rows (same format pilot_positions.py reads from pairs*.json):
//   { bp: our position, pool, t: our open, lp: leader position, lt: leader open, leader: label, lsig: leader open sig }
// Opens with no match are written with lp = "" so they show up in the table as unmatched.
import fs from "node:fs";
import { rpc, rpcHost, signaturesSince } from "./rpc.mjs";

const { decodeMeteoraTx } = await import(new URL("../../../packages/core/dist/meteora/decode.js", import.meta.url));
const [inp, sinceIso, leadersArg, out] = process.argv.slice(2);
if (!out) throw new Error("usage: leader_lag.mjs <bot_all.json> <sinceIso> <label=address,...> <out.json>");
console.error("rpc", rpcHost());
const leaders = leadersArg.split(",").map((s) => {
  const [label, address] = s.split("=");
  return { label, address };
});
const since = Date.parse(sinceIso) / 1000;
const opens = JSON.parse(fs.readFileSync(inp)).filter((x) => x.t >= since && !x.err && x.evs.some((e) => e.name === "PositionCreate"));
console.error("pilot opens", opens.length);
if (!opens.length) {
  fs.writeFileSync(out, "[]");
  process.exit(0);
}
const t0 = Math.min(...opens.map((o) => o.t)) - 300;
const cands = [];
for (const l of leaders) {
  const s = await signaturesSince(l.address, t0);
  console.error("leader", l.label, "sigs", s.length);
  for (const x of s) if (!x.err) cands.push({ ...x, leader: l.label });
}
const txCache = new Map();
const getTx = async (sig) => {
  if (!txCache.has(sig)) txCache.set(sig, await rpc("getTransaction", [sig, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]));
  return txCache.get(sig);
};
const res = [];
for (const o of opens) {
  const ev = o.evs.find((e) => e.name === "PositionCreate");
  const near = cands.filter((s) => s.blockTime <= o.t && s.blockTime >= o.t - 120).sort((a, b) => b.blockTime - a.blockTime);
  let hit = null;
  for (const s of near) {
    const tx = await getTx(s.signature);
    let dec = [];
    try {
      dec = decodeMeteoraTx(tx);
    } catch {}
    const pc = dec.find((d) => d.kind === "event" && d.name === "PositionCreate" && String(d.data.lb_pair) === ev.pool);
    if (pc) {
      hit = { s, lp: String(pc.data.position) };
      break;
    }
  }
  res.push({ bp: ev.position, pool: ev.pool, t: o.t, lp: hit?.lp ?? "", lt: hit ? hit.s.blockTime : null, leader: hit?.s.leader ?? "", lsig: hit?.s.signature ?? "" });
  console.error(JSON.stringify(res.at(-1)));
}
fs.writeFileSync(out, JSON.stringify(res, null, 1));
console.error("matched", res.filter((r) => r.lp).length, "of", res.length);
