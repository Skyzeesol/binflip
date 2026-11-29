// İlginç's opens, one row each, with what was KNOWN about the pool BEFORE the open (the recorder's
// newest universe snapshot taken before the open's block time, at most MAX_AGE old; the DexScreener
// universe record taken right after that snapshot; the pool's volatility sample if it was tracked).
// Then a minimum-condition table: for each parameter, coverage, the observed minimum, the bottom
// 5 %, and what a threshold costs: how many of the leader's real opens it would have missed and how
// many of the SOL pools he did NOT pick in the same snapshot it removes. Thresholds come from the
// TRAIN period and are checked unchanged on the TEST period.
//
//   node opens_table.mjs <recorder dir> <out dir> [splitISO]
// Writes: <out>/opens.csv, <out>/thresholds.csv, <out>/coverage.json, <out>/SUMMARY.md
import fs from "node:fs";
import path from "node:path";
import { gzLines } from "./gzlines.mjs";

export const WSOL = "So11111111111111111111111111111111111111112";
export const MAX_AGE_MS = 5 * 60_000;
export const UNKNOWN = "bilinmiyor";
export const SCOUT_V0 = { tvl: 3000, "vol_30m": 3000, ageH: 1 };

/** Meteora universe pool → flat features (USD; age in hours at time t). */
export function meteoraFeatures(p, t) {
  const f = {
    tvl: p.tvl, mcap: p.mc, holders: p.h, ageH: p.c ? (t - p.c) / 3.6e6 : undefined,
    baseFeePct: p.bf, dynFeePct: p.df, binStep: p.bs,
  };
  for (const [w, v] of Object.entries(p.v ?? {})) f[`vol_${w}`] = v;
  for (const [w, v] of Object.entries(p.f ?? {})) f[`fees_${w}`] = v;
  for (const [w, v] of Object.entries(p.ftr ?? {})) f[`feeTvl_${w}`] = v;
  return f;
}

/** DexScreener compact pair → flat features. */
export function dexFeatures(d) {
  if (!d) return {};
  const f = { dexLiqUsd: d.liq, dexMcap: d.mc, dexFdv: d.fdv };
  for (const [w, v] of Object.entries(d.v ?? {})) f[`dexVol_${w}`] = v;
  for (const [w, v] of Object.entries(d.pc ?? {})) f[`dexPriceChg_${w}`] = v;
  for (const [w, v] of Object.entries(d.tx ?? {})) { f[`dexBuys_${w}`] = v?.buys; f[`dexSells_${w}`] = v?.sells; }
  return f;
}

/** Newest record with t <= at and at - t <= maxAge (records sorted by t). Binary search. */
export function latestBefore(recs, at, maxAge = MAX_AGE_MS) {
  let lo = 0, hi = recs.length - 1, best = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (recs[m].t <= at) { best = m; lo = m + 1; } else hi = m - 1; }
  if (best < 0 || at - recs[best].t > maxAge) return null;
  return recs[best];
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))] : undefined);

/**
 * rows: [{ period: "train"|"test", chosen: {feature: value}, others: [{feature: value}] }]
 * For one feature and threshold thr (keep if value >= thr): missed opens and removed others, per period.
 */
export function thresholdCost(rows, feature, thr, period) {
  let n = 0, known = 0, missed = 0, others = 0, othersKnown = 0, removed = 0;
  for (const r of rows) {
    if (r.period !== period) continue;
    n++;
    const v = num(r.chosen[feature]);
    if (v !== undefined) { known++; if (v < thr) missed++; }
    for (const o of r.others) { others++; const w = num(o[feature]); if (w !== undefined) { othersKnown++; if (w < thr) removed++; } }
  }
  return { n, known, missed, missedPct: known ? +((100 * missed) / known).toFixed(1) : null, others, othersKnown, removed, removedPct: othersKnown ? +((100 * removed) / othersKnown).toFixed(1) : null };
}

/** Scout-style combined rule: a missing value fails (as in apps/mm/src/scout.ts). */
export function combinedCost(rows, rule, period) {
  const pass = (f) => Object.entries(rule).every(([k, thr]) => num(f[k]) !== undefined && f[k] >= thr);
  let n = 0, missed = 0, others = 0, removed = 0;
  for (const r of rows) {
    if (r.period !== period) continue;
    n++; if (!pass(r.chosen)) missed++;
    for (const o of r.others) { others++; if (!pass(o)) removed++; }
  }
  return { n, missed, missedPct: n ? +((100 * missed) / n).toFixed(1) : null, others, removed, removedPct: others ? +((100 * removed) / others).toFixed(1) : null };
}

/** The minimum-condition table (one line per feature). */
export function thresholdTable(rows, features) {
  const out = [];
  for (const k of features) {
    const all = rows.map((r) => num(r.chosen[k]));
    const known = all.filter((v) => v !== undefined).sort((a, b) => a - b);
    const train = rows.filter((r) => r.period === "train").map((r) => num(r.chosen[k])).filter((v) => v !== undefined).sort((a, b) => a - b);
    const line = {
      feature: k, opens: rows.length, known: known.length, missingPct: rows.length ? +((100 * (rows.length - known.length)) / rows.length).toFixed(1) : null,
      min: known[0], p05: quantile(known, 0.05), median: quantile(known, 0.5),
      trainN: train.length, trainMin: train[0], trainP05: quantile(train, 0.05),
    };
    for (const [name, thr] of [["trainMin", line.trainMin], ["trainP05", line.trainP05]]) {
      if (thr === undefined) continue;
      const tr = thresholdCost(rows, k, thr, "train"), te = thresholdCost(rows, k, thr, "test");
      Object.assign(line, {
        [`${name}_trainMissed`]: tr.missed, [`${name}_trainRemovedPct`]: tr.removedPct,
        [`${name}_testMissed`]: te.missed, [`${name}_testKnown`]: te.known, [`${name}_testMissedPct`]: te.missedPct, [`${name}_testRemoved`]: te.removed, [`${name}_testOthersKnown`]: te.othersKnown, [`${name}_testRemovedPct`]: te.removedPct,
      });
    }
    out.push(line);
  }
  return out;
}

export function toCsv(rows, cols) {
  const esc = (v) => {
    if (v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v))) return UNKNOWN;
    const s = typeof v === "number" ? String(+v.toPrecision(8)) : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n") + "\n";
}

export const istanbul = (ms) => new Date(ms).toLocaleString("sv-SE", { timeZone: "Europe/Istanbul" });

// ── main ───────────────────────────────────────────────────────────────────────
async function main() {
  const [dir, outDir, splitArg] = process.argv.slice(2);
  if (!dir || !outDir) { console.error("usage: node opens_table.mjs <recorder dir> <out dir> [splitISO]"); process.exit(2); }
  const { decodeMeteoraTx } = await import("../../packages/core/dist/meteora/decode.js");
  const { leaderEvents } = await import("../../apps/mm/dist/leaderEvents.js");
  const LEADER = process.env.LEADER ?? "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU";
  fs.mkdirSync(outDir, { recursive: true });
  const shards = (kind) => fs.readdirSync(dir).filter((f) => f.startsWith(kind + ".") && f.endsWith(".jsonl.gz")).sort();

  // 1) opens
  const opens = [];
  const seen = new Set();
  for (const f of shards("tx")) for await (const line of gzLines(path.join(dir, f))) {
    let tx; try { tx = JSON.parse(line); } catch { continue; }
    if (tx.meta?.err || !tx.blockTime) continue;
    let dec = []; try { dec = decodeMeteoraTx(tx); } catch { continue; }
    const sig = tx.signature ?? tx.transaction?.signatures?.[0];
    for (const ev of leaderEvents(dec, LEADER)) {
      if (ev.kind !== "open" || seen.has(ev.position)) continue;
      seen.add(ev.position);
      const add = dec.find((d) => d.kind === "event" && (d.name === "AddLiquidity" || d.name === "Rebalancing") && String(d.data.position) === ev.position);
      opens.push({ sig, slot: tx.slot, t: tx.blockTime * 1000, position: ev.position, pool: ev.pool, side: ev.side, lotSol: Number(ev.amountY) / 1e9, amountX: ev.amountX.toString(), lower: ev.lower, width: ev.width, activeBin: add ? Number(add.data.active_bin_id) : undefined });
    }
  }
  opens.sort((a, b) => a.t - b.t);
  const neededPools = new Set(opens.map((o) => o.pool));

  // 2) universe snapshots: keep only the pools' features (SOL-Y pools, for the "others"), compactly
  // pass 1: snapshot times only; pass 2: keep in full only the snapshots some open uses (memory)
  const snaps = [];
  const tOf = (line) => { const m = /"t":(\d+)/.exec(line.slice(0, 40)); return m ? Number(m[1]) : JSON.parse(line).t; };
  for (const f of shards("universe")) for await (const line of gzLines(path.join(dir, f))) { try { snaps.push({ t: tOf(line), byPool: null }); } catch {} }
  snaps.sort((a, b) => a.t - b.t);
  const used = new Set(opens.map((o) => latestBefore(snaps, o.t)?.t).filter((x) => x !== undefined));
  const snapByT = new Map(snaps.map((s) => [s.t, s]));
  for (const f of shards("universe")) for await (const line of gzLines(path.join(dir, f))) {
    let t; try { t = tOf(line); } catch { continue; }
    if (!used.has(t)) continue;
    try {
      const j = JSON.parse(line);
      const byPool = new Map();
      for (const p of j.pools ?? []) if (p.y === WSOL || neededPools.has(p.a)) byPool.set(p.a, { n: p.n, y: p.y, f: meteoraFeatures(p, j.t) });
      snapByT.get(t).byPool = byPool;
    } catch {}
  }

  // 3) DexScreener universe records: only those taken between a used snapshot and its open
  const windows = opens.map((o) => [latestBefore(snaps, o.t)?.t, o.t]).filter(([a]) => a !== undefined);
  const inWindow = (t) => windows.some(([a, b]) => t >= a && t <= b);
  const dex = [];
  for (const f of shards("dex")) for await (const line of gzLines(path.join(dir, f))) {
    try {
      if (!line.includes('"kind":"universe"')) continue;
      const t = tOf(line);
      if (!inWindow(t)) continue;
      const j = JSON.parse(line);
      dex.push({ t: j.t, kind: j.kind, pairs: j.pairs });
    } catch {}
  }
  dex.sort((a, b) => a.t - b.t);
  const dexUsed = new Set();
  const vol = new Map(); // pool → [{t, va}]
  for (const f of shards("pool")) for await (const line of gzLines(path.join(dir, f))) {
    try {
      const j = JSON.parse(line);
      for (const [a, arr] of Object.entries(j.pools ?? {})) if (neededPools.has(a)) { if (!vol.has(a)) vol.set(a, []); vol.get(a).push({ t: j.t, active: arr[0], va: arr[1] }); }
    } catch {}
  }
  for (const v of vol.values()) v.sort((a, b) => a.t - b.t);

  // 4) one row per open
  const csvRows = [], analysis = [];
  const featureKeys = new Set();
  let matched = 0, noSnap = 0, notInSnap = 0;
  const split = splitArg ? Date.parse(splitArg) : null;
  for (const o of opens) {
    const s = latestBefore(snaps, o.t);
    const row = { signature: o.sig, slot: o.slot, timeIstanbul: istanbul(o.t), timeUtc: new Date(o.t).toISOString(), pool: o.pool, position: o.position, side: o.side, lotSol: o.lotSol, amountX: o.amountX, lowerBin: o.lower, width: o.width, activeBin: o.activeBin };
    const p = s?.byPool?.get(o.pool);
    if (!s) { noSnap++; row.snapshotStatus = "no_snapshot_within_5min"; }
    else if (!p) { notInSnap++; row.snapshotStatus = "pool_not_in_snapshot"; row.snapshotTimeUtc = new Date(s.t).toISOString(); row.snapshotAgeSec = Math.round((o.t - s.t) / 1000); }
    else {
      matched++;
      row.snapshotStatus = "matched";
      row.snapshotTimeUtc = new Date(s.t).toISOString();
      row.snapshotAgeSec = Math.round((o.t - s.t) / 1000);
      row.pair = p.n;
      Object.assign(row, p.f);
      // the DexScreener universe record that belongs to this snapshot (taken right after it, still before the open)
      const d = dex.filter((x) => x.kind === "universe" && x.t >= s.t && x.t <= o.t).at(-1) ?? null;
      let dexAll = null;
      if (d) {
        dexUsed.add(d.t);
        dexAll = new Map((d.pairs ?? []).map((q) => [q.a, q]));
        const dp = dexAll.get(o.pool);
        if (dp) { row.dexTimeUtc = new Date(d.t).toISOString(); row.dexAgeSec = Math.round((o.t - d.t) / 1000); Object.assign(row, dexFeatures(dp)); }
      }
      const vs = vol.get(o.pool) ? latestBefore(vol.get(o.pool), o.t) : null;
      if (vs) { row.volatilityAccumulator = vs.va; row.volatilityAgeSec = Math.round((o.t - vs.t) / 1000); }
      // the pools he did NOT pick in the same snapshot: SOL-Y, not the chosen one
      const others = [];
      for (const [a, q] of s.byPool) {
        if (a === o.pool || q.y !== WSOL) continue;
        others.push({ ...q.f, ...(dexAll ? dexFeatures(dexAll.get(a)) : {}) });
      }
      const chosen = { ...p.f, ...dexFeatures(dexAll?.get(o.pool)), volatilityAccumulator: row.volatilityAccumulator };
      for (const k of Object.keys(chosen)) featureKeys.add(k);
      analysis.push({ t: o.t, chosen, others, solY: p.y === WSOL });
    }
    csvRows.push(row);
  }
  const splitT = split ?? (analysis.length ? analysis[Math.floor(analysis.length / 2)].t : 0);
  for (const a of analysis) a.period = a.t < splitT ? "train" : "test";

  // CSV columns: fixed head, then every feature seen (windows as their own columns)
  const head = ["signature", "slot", "timeIstanbul", "timeUtc", "pool", "pair", "position", "side", "lotSol", "amountX", "binStep", "activeBin", "lowerBin", "width", "snapshotStatus", "snapshotTimeUtc", "snapshotAgeSec", "dexTimeUtc", "dexAgeSec", "volatilityAccumulator", "volatilityAgeSec"];
  const rest = [...new Set(csvRows.flatMap((r) => Object.keys(r)))].filter((k) => !head.includes(k)).sort();
  fs.writeFileSync(path.join(outDir, "opens.csv"), toCsv(csvRows, [...head, ...rest]));

  // threshold table: only SOL-Y opens (the scout's universe); binStep is a set rule, not a minimum
  const solRows = analysis.filter((a) => a.solY);
  const feats = [...featureKeys].filter((k) => k !== "binStep").sort();
  const table = thresholdTable(solRows, feats);
  const tcols = ["feature", "opens", "known", "missingPct", "min", "p05", "median", "trainN", "trainMin", "trainP05",
    "trainMin_testMissed", "trainMin_testKnown", "trainMin_testMissedPct", "trainMin_testRemoved", "trainMin_testOthersKnown", "trainMin_testRemovedPct",
    "trainP05_testMissed", "trainP05_testKnown", "trainP05_testMissedPct", "trainP05_testRemoved", "trainP05_testOthersKnown", "trainP05_testRemovedPct",
    "trainMin_trainMissed", "trainMin_trainRemovedPct", "trainP05_trainMissed", "trainP05_trainRemovedPct"];
  fs.writeFileSync(path.join(outDir, "thresholds.csv"), toCsv(table, tcols));

  // Scout v0 thresholds: one by one and together, both periods
  const scout = {};
  for (const [k, thr] of Object.entries(SCOUT_V0)) scout[`${k}>=${thr}`] = { train: thresholdCost(solRows, k, thr, "train"), test: thresholdCost(solRows, k, thr, "test") };
  scout.combined = { train: combinedCost(solRows, SCOUT_V0, "train"), test: combinedCost(solRows, SCOUT_V0, "test") };

  const first = (kind) => shards(kind)[0], last = (kind) => shards(kind).at(-1);
  const coverage = {
    recorderDir: dir, generatedAt: new Date().toISOString(),
    opensTotal: opens.length, opensMatched: matched, opensNoSnapshotWithin5min: noSnap, opensPoolNotInSnapshot: notInSnap,
    opensBySide: Object.fromEntries(Object.entries(opens.reduce((m, o) => ((m[o.side] = (m[o.side] ?? 0) + 1), m), {}))),
    matchedSolY: solRows.length, train: solRows.filter((r) => r.period === "train").length, test: solRows.filter((r) => r.period === "test").length,
    split: new Date(splitT).toISOString(),
    firstOpen: opens[0] ? new Date(opens[0].t).toISOString() : null, lastOpen: opens.at(-1) ? new Date(opens.at(-1).t).toISOString() : null,
    shards: Object.fromEntries(["tx", "universe", "dex", "pool"].map((k) => [k, { files: shards(k).length, first: first(k) ?? null, last: last(k) ?? null }])),
    universeSnapshots: snaps.length, dexRecords: dex.length,
    medianOthersPerOpen: solRows.length ? solRows.map((r) => r.others.length).sort((a, b) => a - b)[Math.floor(solRows.length / 2)] : null,
    scoutV0: scout,
  };
  fs.writeFileSync(path.join(outDir, "coverage.json"), JSON.stringify(coverage, null, 1));

  const md = [];
  md.push(`# İlginç açılışları — karar anı verisi (${new Date().toISOString().slice(0, 16)}Z)`, "");
  md.push(`- Toplam açılış: **${opens.length}** (${Object.entries(coverage.opensBySide).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  md.push(`- Açılış öncesi görüntüyle eşleşen: **${matched}**`);
  md.push(`- Görüntüsü eksik: **${noSnap + notInSnap}** (5 dk içinde görüntü yok: ${noSnap}; görüntüde havuz yok: ${notInSnap})`);
  md.push(`- Eşik analizi (SOL = Y, eşleşen): ${solRows.length} açılış, eğitim ${coverage.train} / test ${coverage.test}, ayrım ${coverage.split}`);
  md.push(`- Kayıt aralığı: açılışlar ${coverage.firstOpen} → ${coverage.lastOpen}; universe görüntüsü ${snaps.length}`, "");
  md.push("## Scout v0 eşikleri", "", "| Eşik | Eğitim: kaçırılan | Eğitim: elenen diğer | Test: kaçırılan | Test: elenen diğer |", "|---|---|---|---|---|");
  for (const [k, v] of Object.entries(scout)) md.push(`| ${k} | ${v.train.missed}/${v.train.known ?? v.train.n} (%${v.train.missedPct}) | %${v.train.removedPct} | ${v.test.missed}/${v.test.known ?? v.test.n} (%${v.test.missedPct}) | %${v.test.removedPct} |`);
  fs.writeFileSync(path.join(outDir, "SUMMARY.md"), md.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
