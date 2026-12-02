// For every leader open: the pool's tx count per minute from 60 min before to 10 min after (signatures only).
import fs from "node:fs";
const RPC = "https://api.mainnet-beta.solana.com";
const rpc = async (m, p) => { for (let i = 0; i < 10; i++) { const j = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).catch(() => ({ error: 1 })); if (!j.error && j.result !== undefined) return j.result; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); } return null; };
const rows = fs.readFileSync(process.argv[2], "utf8").trim().split("\n");
const hdr = rows[0].split(","); const ix = (k) => hdr.indexOf(k);
const opens = rows.slice(1).map((l) => l.split(",")).map((c) => ({ sig: c[ix("signature")], pool: c[ix("pool")], t: Date.parse(c[ix("timeUtc")]) / 1000, slot: Number(c[ix("slot")]) }));
const out = fs.createWriteStream(process.argv[3], { flags: "a" });
const doneSet = new Set(fs.existsSync(process.argv[3]) ? fs.readFileSync(process.argv[3], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).sig) : []);
const work = opens.filter((o) => !doneSet.has(o.sig));
async function one(o) {
  const t0 = o.t - 3600, t1 = o.t + 600;
  // page back from a signature at/after t1: start from the open's own signature for the "before" side, and fetch newer ones with until
  const counts = {};
  let pages = 0, truncated = false;
  // after the open: signatures newer than the open (until = open sig), paged from the newest after t1 is not possible; use 'until' with limit and accept the latest window
  let before = undefined;
  // older side: from the open signature backwards
  before = o.sig;
  for (;;) {
    const s = await rpc("getSignaturesForAddress", [o.pool, { limit: 1000, before }]);
    if (!s) return { sig: o.sig, error: "rpc" };
    pages++;
    for (const x of s) { if (x.blockTime < t0) break; const m = Math.floor((x.blockTime - o.t) / 60); counts[m] = (counts[m] ?? 0) + 1; }
    if (s.length < 1000 || s.at(-1).blockTime < t0) break;
    before = s.at(-1).signature;
    if (pages >= 8) { truncated = true; break; }
  }
  return { sig: o.sig, pool: o.pool, t: o.t, counts, truncated };
}
let i = 0;
async function worker() { for (;;) { const o = work[i++]; if (!o) return; const r = await one(o); out.write(JSON.stringify(r) + "\n"); } }
await Promise.all(Array.from({ length: 4 }, worker));
out.end();
console.log("done", work.length);
