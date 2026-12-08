// Wallet-rotation watch: has İlginç's operator moved to a new bot wallet?
//
// Observed pattern (Nov–Dec 2026): every bot wallet is funded and drained through a fixed
// pass-through address, and the pass-throughs stay the same across rotations:
//   2V6JHP… → GcEZ… → BviQ…   (until 19 Nov)    then  BviQ… → GcEZ… → 9BeSx…   (7–8 Dec)
//   4XYoT…  → 3vc8Ym… → HGhR… (until 3 Dec)     then  HGhR… → 3vc8Ym… → AhWZf… (8 Dec)
// So: watch the pass-throughs' outgoing SOL. A destination that is not a known wallet and that
// starts DLMM market-making with the engine's rules (width = round(100/bin_step), moves ~2 bins out
// of range, new range 1 bin from the active bin) is a new bot wallet.
//
//   node rotation_watch.mjs [--known a,b,c] [--pass a,b] [--sigs 100]
// Prints one line per candidate and writes nothing; exit code 2 if a likely new wallet is found.
import { rpc } from "./rpc.mjs";

export const PASS_THROUGH = ["GcEZcxtJFj2yBHmc912ThoeEXTy1fzeSizRz8NPQqUr4", "3vc8YmazVANcvVixBwKEA3iaAqNfxEMncDpuHeQu6vgB"];
export const KNOWN = [
  "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU", "HGhR8Z2iPjWbV71zcxZAgrFMKycXmiuyvu26veDyRLPL", // old bots
  "9BeSxFxjzrp7aMqWNYDavpMicPqCBaJWatknUkhPQoP2", "AhWZfMBsTagFgscRfv9fLZZEzEhbM7uo2jwJVq9eXhVQ", // bots since 7–8 Dec
  "2V6JHPGV8ZmPffC84aEgR1d82yKqw4okAu99Ckefer26", "4XYoTKEtfYoFfSjUQh9Ym3gi34hytsYBaqaEExsjj3vb", "9xuDXF7tk4W14BzKefGAuZVzVq15ExJ8mSx1Ejjwimf8", // upstream
];
export const MIN_SOL = 0.5; // transfers below this are dust / fees, not funding

/**
 * Outgoing SOL transfers of a pass-through address, from parsed transactions.
 * @param {Array<{blockTime:number, transaction:{message:{instructions:any[]}}}>} txs jsonParsed txs
 * @returns {Map<string,{n:number, sol:number, first:number, last:number}>} destination → totals
 */
export function outgoing(txs, from, minSol = MIN_SOL) {
  const out = new Map();
  for (const tx of txs) {
    for (const ix of tx?.transaction?.message?.instructions ?? []) {
      if (ix.program !== "system" || ix.parsed?.type !== "transfer") continue;
      const { source, destination, lamports } = ix.parsed.info;
      if (source !== from || lamports < minSol * 1e9) continue;
      const o = out.get(destination) ?? { n: 0, sol: 0, first: Infinity, last: 0 };
      o.n++; o.sol += lamports / 1e9; o.first = Math.min(o.first, tx.blockTime); o.last = Math.max(o.last, tx.blockTime);
      out.set(destination, o);
    }
  }
  return out;
}

/**
 * Does a wallet trade like the engine? Input: its leader events (apps/mm leaderEvents) with the
 * pool's bin step attached. Returns the share of opens and moves that follow each rule.
 * @param {Array<{kind:string, width?:number, binStep:number, active?:number, old?:{lower:number,upper:number}, next?:{lower:number,upper:number,side:string}}>} evs
 */
export function engineScore(evs) {
  const rule = (bs) => Math.max(1, Math.round(100 / bs));
  let opens = 0, openOk = 0, moves = 0, widthOk = 0, gapOk = 0, trig2 = 0;
  for (const e of evs) {
    if (e.kind === "open") {
      opens++;
      // very small bin steps are opened at the 70-bin SDK limit and widened later
      if (e.width === rule(e.binStep) || (rule(e.binStep) > 70 && e.width === 70)) openOk++;
    } else if (e.kind === "rebalance") {
      moves++;
      if (e.next.upper - e.next.lower + 1 === rule(e.binStep)) widthOk++;
      const gap = e.next.side === "sol" ? e.active - e.next.upper : e.next.lower - e.active;
      if (gap === 1) gapOk++;
      const out = e.active < e.old.lower ? e.old.lower - e.active : e.active > e.old.upper ? e.active - e.old.upper : 0;
      if (out === 2) trig2++;
    }
  }
  const pct = (a, b) => (b ? Math.round((100 * a) / b) : null);
  const s = { opens, moves, openWidthPct: pct(openOk, opens), moveWidthPct: pct(widthOk, moves), gap1Pct: pct(gapOk, moves), trigger2Pct: pct(trig2, moves) };
  // BviQ / 9BeSx / AhWZf: widths 100 %, gap 100 %, trigger-at-2 ≈ 67–71 %.
  s.engineLike = opens + moves >= 10 && (s.openWidthPct ?? 100) >= 90 && (s.moveWidthPct ?? 0) >= 90 && (s.gap1Pct ?? 0) >= 90 && (s.trigger2Pct ?? 0) >= 40;
  return s;
}

async function txsOf(addr, limit, encoding) {
  const sigs = ((await rpc("getSignaturesForAddress", [addr, { limit }])) ?? []).filter((s) => !s.err);
  const out = [];
  for (let i = 0; i < sigs.length; i += 6) {
    const got = await Promise.all(sigs.slice(i, i + 6).map((s) => rpc("getTransaction", [s.signature, { encoding, maxSupportedTransactionVersion: 1, commitment: "confirmed" }])));
    out.push(...got.filter(Boolean));
  }
  return out;
}

async function main() {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const pass = arg("--pass", PASS_THROUGH.join(",")).split(",");
  const known = new Set([...arg("--known", KNOWN.join(",")).split(","), ...pass]);
  const limit = +arg("--sigs", "100");
  const { decodeMeteoraTx } = await import("../../packages/core/dist/meteora/decode.js");
  const { leaderEvents } = await import("../../apps/mm/dist/leaderEvents.js");
  const binSteps = new Map();
  const binStep = async (pool) => {
    if (!binSteps.has(pool)) { const a = await rpc("getAccountInfo", [pool, { encoding: "base64" }]); binSteps.set(pool, Buffer.from(a.value.data[0], "base64").readUInt16LE(80)); }
    return binSteps.get(pool);
  };
  let found = 0;
  for (const p of pass) {
    const dests = outgoing(await txsOf(p, limit, "jsonParsed"), p);
    for (const [d, o] of dests) {
      const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16);
      if (known.has(d)) { console.log(`${p.slice(0, 6)} → ${d.slice(0, 6)} known  ${o.n}× ${o.sol.toFixed(2)} SOL, last ${iso(o.last)}`); continue; }
      const evs = [];
      for (const tx of await txsOf(d, 150, "json")) {
        let dec; try { dec = decodeMeteoraTx(tx); } catch { continue; }
        for (const e of leaderEvents(dec, d)) if (e.kind !== "close") evs.push({ ...e, binStep: await binStep(e.pool) });
      }
      const s = engineScore(evs);
      if (s.engineLike) found++;
      console.log(`${p.slice(0, 6)} → ${d} NEW ${o.n}× ${o.sol.toFixed(2)} SOL, first ${iso(o.first)} · ${s.engineLike ? "LIKELY NEW BOT" : "not engine-like (yet)"} ${JSON.stringify(s)}`);
    }
  }
  process.exitCode = found ? 2 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
