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

/** Verdict for a train-fixed threshold checked on the test period. */
export function verdict(testKnown, missedPct, missingPct, minKnown = 20) {
  if (testKnown < minKnown || missingPct > 30) return "veri_yetersiz";
  if (missedPct <= 5) return "tutarli";
  if (missedPct > 10) return "fazla_eliyor";
  return "sinirda";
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
        [`${name}_testMissed`]: te.missed, [`${name}_testKnown`]: te.known, [`${name}_testMissedPct`]: te.missedPct,
        [`${name}_testMissingData`]: te.n - te.known, // opens with no value: not counted as misses
        [`${name}_testRemoved`]: te.removed, [`${name}_testOthersKnown`]: te.othersKnown, [`${name}_testRemovedPct`]: te.removedPct,
        [`${name}_verdict`]: verdict(te.known, te.missedPct ?? 100, line.missingPct ?? 100),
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
/** A snapshot read whose completion time is not recorded counts as known at its start only when
 * it started at least this long before the open (the old recorder wrote the round's START time). */
export const UNCERTAIN_MS = 60_000;
const REASON_FIELD = { tvl_low: (p) => p.tvl, tvl_high: (p) => p.tvl, volume_low: (p) => p.v?.["30m"], no_fee_rate: (p) => p.ftr?.["30m"], too_new: (p) => p.c };

/** Full Scout v0 eligibility of the chosen pool among the others, at the open's time. Reasons split
 * into "below/above the rule" and "no data" (a missing value fails the rule in the scout). */
export function fullScout(rankUniverse, chosenRaw, othersRaw, nowMs) {
  const c = rankUniverse([chosenRaw, ...othersRaw], nowMs, { held: new Set(), lastExitMs: new Map() });
  const me = c.find((x) => x.pool === chosenRaw.a);
  const missing = me.reasons.filter((r) => REASON_FIELD[r] && REASON_FIELD[r](chosenRaw) === undefined);
  const others = c.filter((x) => x.pool !== chosenRaw.a);
  return { pass: me.eligible, reasons: me.reasons, missingOnly: !me.eligible && missing.length === me.reasons.length, othersN: others.length, othersRemoved: others.filter((x) => !x.eligible).length };
}

async function main() {
  const [dir, outDir, splitArg] = process.argv.slice(2);
  if (!dir || !outDir) { console.error("usage: node opens_table.mjs <recorder dir> <out dir> [splitISO]"); process.exit(2); }
  const { decodeMeteoraTx } = await import("../../packages/core/dist/meteora/decode.js");
  const { leaderEvents } = await import("../../apps/mm/dist/leaderEvents.js");
  const { rankUniverse, SCOUT_RULES_V0 } = await import("../../apps/mm/dist/scout.js");
  const LEADER = process.env.LEADER ?? "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU";
  fs.mkdirSync(outDir, { recursive: true });
  const shards = (kind) => fs.readdirSync(dir).filter((f) => f.startsWith(kind + ".") && f.endsWith(".jsonl.gz")).sort();
  const head40 = (line, key) => { const m = new RegExp(`"${key}":(\\d+)`).exec(line.slice(0, 80)); return m ? Number(m[1]) : undefined; };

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

  // 2) universe snapshots. Known time = tEnd (last page received) when recorded, else the round's start.
  //    Pass 1 reads times only; pass 2 keeps in full only the snapshots some open uses.
  const snaps = [];
  for (const f of shards("universe")) for await (const line of gzLines(path.join(dir, f))) {
    try { const t0 = head40(line, "t") ?? JSON.parse(line).t; const tEnd = head40(line, "tEnd"); snaps.push({ t: tEnd ?? t0, start: t0, tEnd, byPool: null }); } catch {}
  }
  snaps.sort((a, b) => a.t - b.t);
  const used = new Set(opens.map((o) => latestBefore(snaps, o.t)?.start).filter((x) => x !== undefined));
  const snapByStart = new Map(snaps.map((s) => [s.start, s]));
  for (const f of shards("universe")) for await (const line of gzLines(path.join(dir, f))) {
    let t0; try { t0 = head40(line, "t") ?? JSON.parse(line).t; } catch { continue; }
    if (!used.has(t0)) continue;
    try {
      const j = JSON.parse(line);
      const byPool = new Map();
      for (const p of j.pools ?? []) if (p.y === WSOL || neededPools.has(p.a)) {
        byPool.set(p.a, {
          n: p.n, x: p.x, y: p.y, px: p.px, lp: p.lp, tg: Array.isArray(p.tg) ? p.tg.join("|") : p.tg, sort: p.s,
          f: meteoraFeatures(p, j.t), raw: { a: p.a, n: p.n, x: p.x, y: p.y, bs: p.bs, tvl: p.tvl, c: p.c, v: p.v, f: p.f, ftr: p.ftr, mc: p.mc },
        });
      }
      snapByStart.get(t0).byPool = byPool;
    } catch {}
  }

  // 3) DexScreener universe records taken between a used snapshot's start and its open
  const windows = opens.map((o) => [latestBefore(snaps, o.t)?.start, o.t]).filter(([a]) => a !== undefined);
  const inWindow = (t) => windows.some(([a, b]) => t >= a && t <= b);
  const dex = [];
  for (const f of shards("dex")) for await (const line of gzLines(path.join(dir, f))) {
    try {
      if (!line.includes('"kind":"universe"')) continue;
      const t = head40(line, "t");
      if (t === undefined || !inWindow(t)) continue;
      const j = JSON.parse(line);
      dex.push({ t: j.t, tEnd: j.tEnd, pairs: j.pairs });
    } catch {}
  }
  dex.sort((a, b) => a.t - b.t);
  // pool samples (tracked pools only): the slot tells for sure whether a sample is before the open
  const poolSamples = new Map(); // pool → [{t, slot, active, va}]
  for (const f of shards("pool")) for await (const line of gzLines(path.join(dir, f))) {
    try {
      const j = JSON.parse(line);
      for (const [a, arr] of Object.entries(j.pools ?? {})) if (neededPools.has(a)) { if (!poolSamples.has(a)) poolSamples.set(a, []); poolSamples.get(a).push({ t: j.t, slot: j.slot, active: arr[0], va: arr[1] }); }
    } catch {}
  }
  for (const v of poolSamples.values()) v.sort((a, b) => a.slot - b.slot);

  // 4) one row per open
  const csvRows = [], analysis = [];
  const featureKeys = new Set();
  let matched = 0, noSnap = 0, notInSnap = 0;
  const inScoutBs = (bs) => SCOUT_RULES_V0.binSteps.includes(bs);
  for (const o of opens) {
    const s = latestBefore(snaps, o.t);
    const row = { signature: o.sig, slot: o.slot, timeIstanbul: istanbul(o.t), timeUtc: new Date(o.t).toISOString(), pool: o.pool, position: o.position, side: o.side, lotSol: o.lotSol, amountX: o.amountX, lowerBin: o.lower, width: o.width, activeBinTx: o.activeBin };
    // active bin and volatility observed BEFORE the open (by slot), tracked pools only
    const ps = (poolSamples.get(o.pool) ?? []).filter((x) => x.slot < o.slot).at(-1);
    if (ps && o.t - ps.t <= MAX_AGE_MS) { row.activeBinPreOpen = ps.active; row.volatilityAccumulator = ps.va; row.poolSampleSlot = ps.slot; row.poolSampleAgeSec = Math.round((o.t - ps.t) / 1000); }
    const p = s?.byPool?.get(o.pool);
    if (s) {
      row.snapshotStartUtc = new Date(s.start).toISOString();
      row.snapshotEndUtc = s.tEnd ? new Date(s.tEnd).toISOString() : undefined;
      row.snapshotAgeSec = Math.round((o.t - s.t) / 1000);
      row.snapshotTime = s.tEnd !== undefined || o.t - s.start >= UNCERTAIN_MS ? "kesin" : "belirsiz";
    }
    if (!s) { noSnap++; row.snapshotStatus = "no_snapshot_within_5min"; }
    else if (!p) { notInSnap++; row.snapshotStatus = "pool_not_in_snapshot"; }
    else {
      matched++;
      row.snapshotStatus = "matched";
      Object.assign(row, { pair: p.n, mintX: p.x, mintY: p.y, priceBeforeOpen: p.px, launchpad: p.lp, tags: p.tg, meteoraList: p.sort }, p.f);
      // the DexScreener universe record of this snapshot, known before the open
      const d = dex.filter((x) => x.t >= s.start && (x.tEnd ?? x.t) <= o.t).at(-1) ?? null;
      let dexAll = null;
      if (d) {
        dexAll = new Map((d.pairs ?? []).map((q) => [q.a, q]));
        const dp = dexAll.get(o.pool);
        if (dp) {
          row.dexStartUtc = new Date(d.t).toISOString();
          row.dexAgeSec = Math.round((o.t - (d.tEnd ?? d.t)) / 1000);
          row.dexTime = d.tEnd !== undefined || o.t - d.t >= UNCERTAIN_MS ? "kesin" : "belirsiz";
          row.dexPriceUsd = dp.px;
          row.dexPairCreated = dp.created ? new Date(dp.created).toISOString() : undefined;
          Object.assign(row, dexFeatures(dp));
        }
      }
      const others = [], othersScout = [], othersRaw = [];
      for (const [a, q] of s.byPool) {
        if (a === o.pool || q.y !== WSOL) continue;
        const f = { ...q.f, ...(dexAll ? dexFeatures(dexAll.get(a)) : {}) };
        others.push(f);
        if (inScoutBs(q.raw.bs)) othersScout.push(f);
        othersRaw.push(q.raw);
      }
      const chosen = { ...p.f, ...dexFeatures(dexAll?.get(o.pool)), volatilityAccumulator: row.volatilityAccumulator };
      for (const k of Object.keys(chosen)) featureKeys.add(k);
      const fs0 = fullScout(rankUniverse, p.raw, othersRaw, o.t);
      row.scoutV0 = fs0.pass ? "gecer" : fs0.missingOnly ? "eksik_veri" : "elenir";
      row.scoutV0Reasons = fs0.reasons.join("|");
      analysis.push({ t: o.t, chosen, others, othersScout, solY: p.y === WSOL, bsInScout: inScoutBs(p.raw.bs), certain: row.snapshotTime === "kesin", scout: fs0 });
    }
    csvRows.push(row);
  }
  const splitT = splitArg ? Date.parse(splitArg) : analysis.length ? analysis[Math.floor(analysis.length / 2)].t : 0;
  for (const a of analysis) a.period = a.t < splitT ? "train" : "test";

  // CSV columns: fixed head, then every feature seen (windows as their own columns)
  const head = ["signature", "slot", "timeIstanbul", "timeUtc", "pool", "pair", "mintX", "mintY", "position", "side", "lotSol", "amountX", "binStep", "activeBinTx", "activeBinPreOpen", "lowerBin", "width",
    "snapshotStatus", "snapshotTime", "snapshotStartUtc", "snapshotEndUtc", "snapshotAgeSec", "dexTime", "dexStartUtc", "dexAgeSec", "poolSampleSlot", "poolSampleAgeSec", "volatilityAccumulator",
    "priceBeforeOpen", "dexPriceUsd", "launchpad", "tags", "meteoraList", "dexPairCreated", "scoutV0", "scoutV0Reasons"];
  const rest = [...new Set(csvRows.flatMap((r) => Object.keys(r)))].filter((k) => !head.includes(k)).sort();
  const cols = [...head, ...rest];
  fs.writeFileSync(path.join(outDir, "opens.csv"), toCsv(csvRows, cols));
  // the five most complete rows, as examples
  const filled = (r) => cols.filter((c) => r[c] !== undefined && r[c] !== null && r[c] !== "").length;
  fs.writeFileSync(path.join(outDir, "samples.csv"), toCsv([...csvRows].sort((a, b) => filled(b) - filled(a)).slice(0, 5), cols));

  // threshold tables: A = every recorded SOL-Y pool; B = what the scout can evaluate (bin step in its set:
  // the structural rule; the threshold being measured is never applied beforehand); A on time-certain opens only
  const solRows = analysis.filter((a) => a.solY);
  const views = {
    A_all: solRows,
    A_certain: solRows.filter((a) => a.certain),
    B_scoutUniverse: solRows.filter((a) => a.bsInScout).map((a) => ({ ...a, others: a.othersScout })),
  };
  const feats = [...featureKeys].filter((k) => k !== "binStep").sort();
  const tcols = ["feature", "opens", "known", "missingPct", "min", "p05", "median", "trainN", "trainMin", "trainP05",
    ...["trainMin", "trainP05"].flatMap((n) => [`${n}_verdict`, `${n}_testMissed`, `${n}_testKnown`, `${n}_testMissedPct`, `${n}_testMissingData`, `${n}_testRemoved`, `${n}_testOthersKnown`, `${n}_testRemovedPct`, `${n}_trainMissed`, `${n}_trainRemovedPct`])];
  const tables = {};
  for (const [name, rows] of Object.entries(views)) {
    tables[name] = thresholdTable(rows, feats);
    fs.writeFileSync(path.join(outDir, `thresholds_${name}.csv`), toCsv(tables[name], tcols));
  }

  // Scout v0's three numeric thresholds one by one and together, and its full rules, per view
  const scoutTables = {};
  for (const [name, rows] of Object.entries(views)) {
    const t = {};
    for (const [k, thr] of Object.entries(SCOUT_V0)) t[`${k}>=${thr}`] = { train: thresholdCost(rows, k, thr, "train"), test: thresholdCost(rows, k, thr, "test") };
    t.three_together = { train: combinedCost(rows, SCOUT_V0, "train"), test: combinedCost(rows, SCOUT_V0, "test") };
    const full = (per) => {
      const r = rows.filter((x) => x.period === per);
      const o = r.reduce((m, x) => ((m.others += x.scout.othersN), (m.removed += x.scout.othersRemoved), m), { others: 0, removed: 0 });
      return { n: r.length, pass: r.filter((x) => x.scout.pass).length, failedBelowRule: r.filter((x) => !x.scout.pass && !x.scout.missingOnly).length, failedMissingData: r.filter((x) => x.scout.missingOnly).length, othersRemovedPct: o.others ? +((100 * o.removed) / o.others).toFixed(1) : null };
    };
    t.full_scout_v0 = { train: full("train"), test: full("test") };
    scoutTables[name] = t;
  }

  const first = (kind) => shards(kind)[0], last = (kind) => shards(kind).at(-1);
  const coverage = {
    recorderDir: dir, generatedAt: new Date().toISOString(), uncertainBelowSec: UNCERTAIN_MS / 1000,
    opensTotal: opens.length, opensMatched: matched, opensNoSnapshotWithin5min: noSnap, opensPoolNotInSnapshot: notInSnap,
    opensMatchedTimeCertain: analysis.filter((a) => a.certain).length, opensMatchedTimeUncertain: analysis.filter((a) => !a.certain).length,
    opensWithDex: csvRows.filter((r) => r.dexTime).length, opensWithPreOpenActiveBin: csvRows.filter((r) => r.activeBinPreOpen !== undefined).length,
    opensBySide: Object.fromEntries(Object.entries(opens.reduce((m, o) => ((m[o.side] = (m[o.side] ?? 0) + 1), m), {}))),
    views: Object.fromEntries(Object.entries(views).map(([k, v]) => [k, { opens: v.length, train: v.filter((r) => r.period === "train").length, test: v.filter((r) => r.period === "test").length, medianOthers: v.length ? v.map((r) => r.others.length).sort((a, b) => a - b)[Math.floor(v.length / 2)] : null }])),
    matchedOutsideScoutBinSteps: solRows.filter((a) => !a.bsInScout).length,
    split: new Date(splitT).toISOString(),
    firstOpen: opens[0] ? new Date(opens[0].t).toISOString() : null, lastOpen: opens.at(-1) ? new Date(opens.at(-1).t).toISOString() : null,
    shards: Object.fromEntries(["tx", "universe", "dex", "pool"].map((k) => [k, { files: shards(k).length, first: first(k) ?? null, last: last(k) ?? null }])),
    universeSnapshots: snaps.length, universeSnapshotsWithEndTime: snaps.filter((s) => s.tEnd !== undefined).length, dexRecords: dex.length,
    scout: scoutTables,
  };
  fs.writeFileSync(path.join(outDir, "coverage.json"), JSON.stringify(coverage, null, 1));

  const pc = (a, b) => (b ? `${a}/${b} (%${((100 * a) / b).toFixed(1)})` : "-");
  const md = [];
  md.push(`# İlginç açılışları — karar anı verisi (${new Date().toISOString().slice(0, 16)}Z)`, "");
  md.push(`- Toplam açılış: **${opens.length}**`);
  md.push(`- Açılış öncesi görüntüyle eşleşen: **${matched}** (zamanı kesin ${coverage.opensMatchedTimeCertain}, belirsiz ${coverage.opensMatchedTimeUncertain}; belirsiz = görüntü açılıştan ${UNCERTAIN_MS / 1000} sn'den kısa önce başlamış ve bitiş zamanı kayıtlı değil)`);
  md.push(`- Görüntüsü eksik: **${noSnap + notInSnap}** (önceki 5 dakikada görüntü yok: ${noSnap}; görüntü var, havuz içinde yok: ${notInSnap})`);
  md.push(`- DexScreener verisi: ${coverage.opensWithDex} açılış; açılış öncesi aktif bin (slot ile): ${coverage.opensWithPreOpenActiveBin} açılış`);
  md.push(`- Ayrım ${coverage.split}. Evrenler: ${Object.entries(coverage.views).map(([k, v]) => `${k} ${v.opens} açılış (eğitim ${v.train} / test ${v.test}, medyan diğer havuz ${v.medianOthers})`).join("; ")}`, "");
  for (const [name, t] of Object.entries(scoutTables)) {
    md.push(`## Scout v0 — ${name}`, "", "| Eşik | Eğitim: kaçırılan | Test: kaçırılan | Test: veri eksik | Test: elenen diğer |", "|---|---|---|---|---|");
    for (const [k, v] of Object.entries(t)) {
      if (k === "full_scout_v0") md.push(`| tam Scout v0 kuralları | ${pc(v.train.failedBelowRule + v.train.failedMissingData, v.train.n)} | ${pc(v.test.failedBelowRule, v.test.n)} | ${v.test.failedMissingData} | %${v.test.othersRemovedPct} |`);
      else md.push(`| ${k === "three_together" ? "üç eşik birlikte" : k} | ${pc(v.train.missed, v.train.known ?? v.train.n)} | ${pc(v.test.missed, v.test.known ?? v.test.n)} | ${(v.test.n - (v.test.known ?? v.test.n))} | %${v.test.removedPct} |`);
    }
    md.push("");
  }
  for (const name of Object.keys(tables)) {
    const by = (vv) => tables[name].filter((l) => l.trainP05_verdict === vv).map((l) => l.feature).join(", ") || "-";
    md.push(`## Eğitimin alt %5'i testte (${name})`, "", `- Tutarlı (testte kaçırılan ≤ %5): ${by("tutarli")}`, `- Sınırda (%5–10): ${by("sinirda")}`, `- Fazla eliyor (> %10): ${by("fazla_eliyor")}`, `- Veri yetersiz (testte < 20 gözlem ya da > %30 eksik): ${by("veri_yetersiz")}`, "");
  }
  fs.writeFileSync(path.join(outDir, "SUMMARY.md"), md.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
