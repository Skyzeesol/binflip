// Scout v0 vs v1 report (forward test). Runs on the server over the shadow service's records and the
// recorder archive. Nothing is sent anywhere.
//
//   SOL_USD=<price> node scout_report.mjs <mm-data dir> <recorder dir> <fromISO> <out dir>
//
// 1) The leader's NEW opens since fromISO (recorder tx archive, one per position, by open signature;
//    hours with no recorded tx are reported as gaps). For each: the newest full candidate table
//    (scout-universe, written by v0) before the open; v0 eligibility/rank as recorded; v1 eligibility/
//    rank recomputed from the same raw rows with SCOUT_RULES_V1 (rules only: held pools and cooldowns
//    of each book are not applied, the same for both). -> recovered opens (v1 yes, v0 no), top-3 rate.
// 2) Each variant's virtual positions closed since fromISO (exit records): inventory result minus the
//    cost assumptions, and an ESTIMATED fee income from the per-decision observations (pool fees of the
//    last 30 min x our share of TVL x the 2-min step, only while the active bin is in our range).
import fs from "node:fs";
import path from "node:path";
import { gzLines } from "./gzlines.mjs";

const LOT_SOL = 0.1;

/** Fee estimate for one virtual position from its obs rows (sorted by t). */
export function feeEstimateSol(obs, solUsd, lotSol = LOT_SOL) {
  let fee = 0;
  for (let i = 1; i < obs.length; i++) {
    const o = obs[i], prev = obs[i - 1];
    const f30 = o.fees?.["30m"], tvl = o.tvl;
    if (!(f30 > 0) || !(tvl > 0) || !o.range) continue;
    const inRange = o.active >= o.range.lower && o.active <= o.range.upper;
    if (!inRange) continue;
    const dtMin = Math.min(10, (o.t - prev.t) / 60); // a missing stretch counts at most 10 min
    const share = Math.min(1, (lotSol * solUsd) / tvl);
    fee += ((f30 / 30) * dtMin * share) / solUsd;
  }
  return fee;
}

/** The leader opened in this pool between 60 min before and 10 min after our virtual open. */
export function leaderInPool(leaderOpensByPool, pool, openSec) {
  const ts = leaderOpensByPool?.get(pool);
  return !!ts && ts.some((t) => t >= openSec - 3600 && t <= openSec + 600);
}

/** Totals over a set of exit rows (estimate on all; bin-level fee only on fully metered rows). */
export function totals(rows) {
  const sum = (rs, k) => rs.reduce((a, r) => a + (r[k] ?? 0), 0);
  const met = rows.filter((r) => r.metered);
  const r5 = (x) => +x.toFixed(5);
  const pct = (a, b) => (b ? +((100 * a) / b).toFixed(2) : null);
  return {
    closed: rows.length, invSol: r5(sum(rows, "invSol")), costSol: r5(sum(rows, "costSol")), feeEstSol: r5(sum(rows, "feeEstSol")), netEstSol: r5(sum(rows, "netEstSol")),
    netEstPctOfLotPerPosition: rows.length ? +((100 * sum(rows, "netEstSol")) / (rows.length * LOT_SOL)).toFixed(2) : null,
    lotSol: +sum(rows, "lotSol").toFixed(4), netEstPctPerSolCommitted: pct(sum(rows, "netEstSol"), sum(rows, "lotSol")),
    winners: rows.filter((r) => r.netEstSol > 0).length, medianHeldMin: rows.length ? rows.map((r) => r.heldMin).sort((a, b) => a - b)[Math.floor(rows.length / 2)] : null,
    // bin-level fee meter (MM_SCOUT_FEE=1): the twin's real fee, on positions metered from their open
    metered: met.length, meteredLotSol: +sum(met, "lotSol").toFixed(4),
    meteredFeeEstSol: r5(sum(met, "feeEstSol")), binFeeSol: r5(sum(met, "binFeeSol")),
    binNetSol: r5(sum(met, "binNetSol")), binNetPctPerSolCommitted: pct(sum(met, "binNetSol"), sum(met, "lotSol")),
    twinNetSol: r5(sum(met, "twinNetSol")), twinNetPctPerSolCommitted: pct(sum(met, "twinNetSol"), sum(met, "lotSol")),
    binWinners: met.filter((r) => r.binNetSol > 0).length,
    byReason: rows.reduce((m, r) => ((m[r.reason] = (m[r.reason] ?? 0) + 1), m), {}),
  };
}

export function summarizeExits(exits, obsById, solUsd, leaderOpensByPool = null) {
  const rows = exits.map((e) => {
    const lot = (e.lotLamports ?? LOT_SOL * 1e9) / 1e9; // v1x opens 1–3 lots
    const inv = e.valueLamports / 1e9 - lot;
    const cost = e.costsLamports / 1e9;
    const fee = feeEstimateSol(obsById.get(e.id) ?? [], solUsd, lot);
    const openSec = Math.round(e.t - e.heldMin * 60);
    const metered = (e.binFeeReads ?? 0) > 0 && e.binFeePartial === false;
    const bin = metered ? {
      binFeeSol: e.binFeeLamports / 1e9,
      binNetSol: inv - cost + e.binFeeLamports / 1e9, // the book's inventory + the real fee
      twinNetSol: e.binValueLamports / 1e9 - lot - cost, // the twin alone: amounts in the real bins + fees
    } : {};
    return { id: e.id, pool: e.pool, reason: e.reason, openUtc: Number.isFinite(openSec) ? new Date(openSec * 1000).toISOString() : null, heldMin: e.heldMin, moves: e.moves, inRangePct: e.inRangePct, downtimeSec: e.downtimeSec ?? 0, lotSol: lot, invSol: inv, costSol: cost, feeEstSol: fee, netEstSol: inv - cost + fee, metered, ...bin, leaderInPool: leaderOpensByPool ? leaderInPool(leaderOpensByPool, e.pool, openSec) : null };
  });
  const out = { ...totals(rows), rows };
  if (leaderOpensByPool) out.byLeader = { inLeaderPool: totals(rows.filter((r) => r.leaderInPool)), scoutOnly: totals(rows.filter((r) => !r.leaderInPool)) };
  return out;
}

async function main() {
  const [mmDir, recDir, fromIso, outDir, recLog] = process.argv.slice(2);
  const solUsd = Number(process.env.SOL_USD);
  if (!mmDir || !recDir || !fromIso || !outDir || !(solUsd > 0)) { console.error("usage: SOL_USD=<price> node scout_report.mjs <mm-data> <recorder> <fromISO> <out>"); process.exit(2); }
  const from = Date.parse(fromIso) / 1000;
  const { decodeMeteoraTx } = await import("../../packages/core/dist/meteora/decode.js");
  const { leaderEvents } = await import("../../apps/mm/dist/leaderEvents.js");
  const { rankUniverse, SCOUT_RULES_V0, SCOUT_RULES_V1 } = await import("../../apps/mm/dist/scout.js");
  // LEADERS=a,b,c: every wallet of the family in the window (rotation); LEADER kept for old calls
  const LEADERS = (process.env.LEADERS ?? process.env.LEADER ?? "BviQcBvnWv5HHxHcouTwRFhrAMPNKuMLzEaSuxCuv6eU").split(",").map((s) => s.trim()).filter(Boolean);
  const recDirs = recDir.split(",").filter(Boolean);
  fs.mkdirSync(outDir, { recursive: true });

  // 1) leader opens + per-hour tx coverage
  const opens = [], seen = new Set(), perHour = new Map();
  const txFiles = recDirs.flatMap((d) => fs.readdirSync(d).filter((f) => f.startsWith("tx.") && f.endsWith(".jsonl.gz")).sort().map((f) => path.join(d, f)));
  const seenSig = new Set();
  for (const file of txFiles) {
    for await (const line of gzLines(file)) {
      let tx; try { tx = JSON.parse(line); } catch { continue; }
      if (!tx.blockTime || tx.blockTime < from) continue;
      const sig0 = tx.signature ?? tx.transaction?.signatures?.[0];
      if (sig0) { if (seenSig.has(sig0)) continue; seenSig.add(sig0); } // a tx recorded by two dirs
      const h = new Date(tx.blockTime * 1000).toISOString().slice(0, 13);
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
      if (tx.meta?.err) continue;
      let dec = []; try { dec = decodeMeteoraTx(tx); } catch { continue; }
      for (const L of LEADERS) for (const ev of leaderEvents(dec, L)) {
        if (ev.kind !== "open" || seen.has(ev.position)) continue;
        seen.add(ev.position);
        opens.push({ sig: sig0, t: tx.blockTime * 1000, leader: L, pool: ev.pool, side: ev.side, lotSol: Number(ev.amountY) / 1e9 });
      }
    }
  }
  opens.sort((a, b) => a.t - b.t);
  const hours = [];
  for (let t = Math.floor(from / 3600) * 3600; t < Date.now() / 1000; t += 3600) hours.push(new Date(t * 1000).toISOString().slice(0, 13));
  const gapHours = hours.filter((h) => !perHour.get(h));
  // recorder health (optional log): an hour with no "stats" line = recorder down; with stats but no tx =
  // the recorder ran but saw no leader tx (leader idle, or the wallet RPC served a stale list)
  // a stats line alone does not prove the wallet feed worked (it kept printing while Helius answered
  // 429): an hour whose cumulative error counter rose is a feed failure, not an idle leader
  const aliveHours = new Set(), errHours = new Set();
  let lastErr = null;
  if (recLog && fs.existsSync(recLog)) for (const line of fs.readFileSync(recLog, "utf8").split("\n")) {
    const m = /^(\d{4}-\d{2}-\d{2}T\d{2}):\d{2}:\d{2}\.\d+Z stats (\{.*\})/.exec(line); if (!m) continue;
    aliveHours.add(m[1]);
    let e = null; try { e = JSON.parse(m[2]).errors; } catch {}
    if (e != null && lastErr != null && e > lastErr) errHours.add(m[1]);
    if (e != null) lastErr = e; // a restart resets the counter: a drop is not an error
  }
  const gapKinds = gapHours.map((h) => ({ hour: h, kind: !recLog ? "unknown" : !aliveHours.has(h) ? "recorder_down" : errHours.has(h) ? "recorder_alive_feed_errors" : "recorder_alive_no_tx_no_errors" }));

  // candidate tables (one per decision, every ~2 min; several GB unpacked): pass 1 reads only their
  // times, pass 2 keeps only the newest table before each open (memory)
  const tFiles = fs.readdirSync(mmDir).filter((f) => f.startsWith("scout-universe.") && f.endsWith(".jsonl.gz")).sort();
  const times = [];
  for (const f of tFiles) for await (const line of gzLines(path.join(mmDir, f))) {
    const m = /"t":(\d+)/.exec(line.slice(0, 30)); if (m && Number(m[1]) >= from - 600) times.push(Number(m[1]));
  }
  times.sort((a, b) => a - b);
  const want = new Set();
  for (const o of opens) {
    const ts = Math.floor(o.t / 1000); let lo = 0, hi = times.length - 1, best = -1;
    while (lo <= hi) { const k = (lo + hi) >> 1; if (times[k] <= ts) { best = k; lo = k + 1; } else hi = k - 1; }
    if (best >= 0 && ts - times[best] <= 300) want.add(times[best]);
  }
  const tables = [];
  for (const f of tFiles) for await (const line of gzLines(path.join(mmDir, f))) {
    const m = /"t":(\d+)/.exec(line.slice(0, 30)); if (m && want.has(Number(m[1]))) tables.push({ t: Number(m[1]), line });
  }
  tables.sort((a, b) => a.t - b.t);
  const findTable = (tSec) => { let lo = 0, hi = tables.length - 1, best = -1; while (lo <= hi) { const k = (lo + hi) >> 1; if (tables[k].t <= tSec) { best = k; lo = k + 1; } else hi = k - 1; } return best >= 0 && tSec - tables[best].t <= 300 ? tables[best] : null; };
  const opensOut = [];
  for (const o of opens) {
    const tb = findTable(Math.floor(o.t / 1000));
    const row = { sig: o.sig, timeUtc: new Date(o.t).toISOString(), leader: o.leader, pool: o.pool, side: o.side, lotSol: o.lotSol };
    if (!tb) { opensOut.push({ ...row, status: "no_table_within_5min" }); continue; }
    const j = JSON.parse(tb.line); const ci = (k) => j.cols.indexOf(k);
    const r0 = j.rows.find((r) => r[ci("pool")] === o.pool);
    if (!r0) { opensOut.push({ ...row, status: "pool_not_in_universe", tableAgeSec: Math.floor(o.t / 1000) - tb.t }); continue; }
    const pools = j.rows.map((r) => ({ a: r[ci("pool")], n: r[ci("name")], y: "So11111111111111111111111111111111111111112", bs: r[ci("binStep")], tvl: r[ci("tvl")], c: r[ci("created")], v: r[ci("volume")], f: r[ci("fees")], ftr: r[ci("feeTvl")], mc: r[ci("mcap")] }));
    // the table only holds what the scout fetched; its rows all passed through rankUniverse (SOL-Y is a v0 reason too)
    // both variants recomputed under the SAME conditions: rules only, no held pools, no cooldowns
    const solPools = pools.filter((p, i) => !(j.rows[i][ci("reasons")] ?? []).includes("sol_not_y"));
    const v0 = rankUniverse(solPools, j.t * 1000, { held: new Set(), lastExitMs: new Map() }, SCOUT_RULES_V0);
    const v1 = rankUniverse(solPools, j.t * 1000, { held: new Set(), lastExitMs: new Map() }, SCOUT_RULES_V1);
    const me0 = v0.find((c) => c.pool === o.pool);
    const me1 = v1.find((c) => c.pool === o.pool);
    opensOut.push({
      ...row, status: "matched", tableAgeSec: Math.floor(o.t / 1000) - tb.t, pair: r0[ci("name")],
      v0Eligible: me0?.eligible ?? false, v0Rank: me0?.rank ?? null, v0Reasons: (me0?.reasons ?? ["sol_not_y"]).join("|"),
      v1Eligible: me1?.eligible ?? false, v1Rank: me1?.rank ?? null, v1Reasons: (me1?.reasons ?? ["sol_not_y"]).join("|"),
      v0RecordedEligible: r0[ci("eligible")] === 1, v0RecordedRank: r0[ci("rank")], // as the running v0 saw it (with its held pools / cooldowns)
      v0Eligibles: v0.filter((c) => c.eligible).length, v1Eligibles: v1.filter((c) => c.eligible).length,
    });
  }
  const m = opensOut.filter((x) => x.status === "matched");
  const selection = {
    leaderOpens: opens.length, matched: m.length, noTable: opensOut.filter((x) => x.status === "no_table_within_5min").length, notInUniverse: opensOut.filter((x) => x.status === "pool_not_in_universe").length,
    v0Eligible: m.filter((x) => x.v0Eligible).length, v1Eligible: m.filter((x) => x.v1Eligible).length,
    recoveredByV1: m.filter((x) => x.v1Eligible && !x.v0Eligible).length, lostByV1: m.filter((x) => !x.v1Eligible && x.v0Eligible).length,
    v0Top3: m.filter((x) => x.v0Rank != null && x.v0Rank <= 3).length, v1Top3: m.filter((x) => x.v1Rank != null && x.v1Rank <= 3).length,
    v0Top10: m.filter((x) => x.v0Rank != null && x.v0Rank <= 10).length, v1Top10: m.filter((x) => x.v1Rank != null && x.v1Rank <= 10).length,
    v0RecordedEligible: m.filter((x) => x.v0RecordedEligible).length,
    v1RejectReasons: m.filter((x) => !x.v1Eligible).reduce((acc, x) => { for (const r of x.v1Reasons.split("|")) acc[r] = (acc[r] ?? 0) + 1; return acc; }, {}),
  };

  // 2) virtual results per variant
  const readKind = (kind) => {
    const out = [];
    for (const f of fs.readdirSync(mmDir).filter((f) => f.startsWith(kind + ".") && f.endsWith(".jsonl")).sort()) {
      for (const line of fs.readFileSync(path.join(mmDir, f), "utf8").split("\n")) { if (!line) continue; try { const r = JSON.parse(line); if (r.t >= from) out.push(r); } catch {} }
    }
    return out;
  };
  const leaderOpensByPool = new Map();
  for (const o of opens) { if (!leaderOpensByPool.has(o.pool)) leaderOpensByPool.set(o.pool, []); leaderOpensByPool.get(o.pool).push(Math.floor(o.t / 1000)); }
  const variants = {};
  for (const kind of ["scout", "scout-v1", "scout-v2", "scout-v1x"]) {
    const recs = readKind(kind);
    if (!recs.length && kind !== "scout" && kind !== "scout-v1") continue; // optional variants
    const obsById = new Map();
    for (const r of recs) if (r.kind === "obs") { if (!obsById.has(r.id)) obsById.set(r.id, []); obsById.get(r.id).push(r); }
    for (const v of obsById.values()) v.sort((a, b) => a.t - b.t);
    const opened = new Set(recs.filter((r) => r.kind === "open").map((r) => r.p.id));
    const exits = recs.filter((r) => r.kind === "exit" && opened.has(r.id)); // opened AND closed in the window
    variants[kind] = { decisions: recs.filter((r) => r.kind === "decision").length, opened: opened.size, ...summarizeExits(exits, obsById, solUsd, leaderOpensByPool) };
  }

  // what the RUNNING variants actually did (their own held pools, cooldowns and 3 slots): a virtual
  // position in the leader's pool opened within 10 min after his open (or already held at that moment)
  const actual = {};
  for (const kind of ["scout", "scout-v1", "scout-v2", "scout-v1x"]) {
    const recs = readKind(kind);
    if (!recs.length && kind !== "scout" && kind !== "scout-v1") continue;
    const opensV = recs.filter((r) => r.kind === "open").map((r) => ({ pool: r.p.pool, t: r.t }));
    const exitsV = recs.filter((r) => r.kind === "exit");
    const heldAt = (pool, t) => opensV.some((o) => o.pool === pool && o.t <= t && !exitsV.some((e) => e.pool === pool && e.t >= o.t && e.t <= t));
    let openedAfter = 0, heldAlready = 0;
    for (const o of opens) {
      const ts = Math.floor(o.t / 1000);
      if (heldAt(o.pool, ts)) heldAlready++;
      else if (opensV.some((v) => v.pool === o.pool && v.t > ts && v.t <= ts + 600)) openedAfter++;
    }
    actual[kind] = { leaderOpens: opens.length, heldAlready, openedWithin10min: openedAfter, caught: heldAlready + openedAfter };
  }
  selection.actual = actual;
  const report = { generatedAt: new Date().toISOString(), from: fromIso, leaders: LEADERS, recorderDirs: recDirs, solUsd, lotSol: LOT_SOL, coverage: { hours: hours.length, gapHours: gapHours.length, gapHourList: gapHours, gapKinds, recorderLog: recLog ?? null }, selection, variants: Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, { ...v, rows: undefined }])) };
  fs.writeFileSync(path.join(outDir, "scout_report.json"), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(outDir, "leader_opens.json"), JSON.stringify(opensOut, null, 1));
  fs.writeFileSync(path.join(outDir, "virtual_positions.json"), JSON.stringify(Object.fromEntries(Object.entries(variants).map(([k, v]) => [k, v.rows])), null, 1));
  const s = selection, V = variants;
  const pct = (a, b) => (b ? `${a}/${b} (%${((100 * a) / b).toFixed(0)})` : "-");
  const md = [
    `# Scout v0 / v1 ara raporu (${report.generatedAt.slice(0, 16)}Z, başlangıç ${fromIso})`, "",
    `Kayıt aracı arşivinde işlem olmayan saat: ${gapHours.length}/${hours.length}: kayıt aracı kapalı ${gapKinds.filter((g) => g.kind === "recorder_down").length}, çalışıyor ama okuma hatası var ${gapKinds.filter((g) => g.kind === "recorder_alive_feed_errors").length}, çalışıyor ve hata yok (lider sessiz olabilir) ${gapKinds.filter((g) => g.kind === "recorder_alive_no_tx_no_errors").length}${recLog ? "" : " (sağlık logu verilmedi)"}. SOL = ${solUsd} $ (fee tahmini için).`, "",
    "## İlginç'in yeni açılışları", "",
    `- Açılış: ${s.leaderOpens}; aday tablosuyla eşleşen ${s.matched}; 5 dk içinde tablo yok ${s.noTable}; havuz Scout'un listesinde yok ${s.notInUniverse}`,
    `- Aynı koşullarda (sadece kurallar; açık havuz ve bekleme süresi yok, iki sürüm için aynı):`,
    `  - Uygun bulunan: v0 ${pct(s.v0Eligible, s.matched)}, v1 ${pct(s.v1Eligible, s.matched)}; v1'in geri kazandığı ${s.recoveredByV1}, kaybettiği ${s.lostByV1}`,
    `  - İlk üçte, görünen açılışlar içinde (sıralama): v0 ${pct(s.v0Top3, s.matched)}, v1 ${pct(s.v1Top3, s.matched)}`,
    `  - İlk üçte, bütün açılışlar içinde (tarama kapsamı dahil): v0 ${pct(s.v0Top3, s.leaderOpens)}, v1 ${pct(s.v1Top3, s.leaderOpens)}`,
    `  - İlk onda: v0 ${pct(s.v0Top10, s.matched)}, v1 ${pct(s.v1Top10, s.matched)}`,
    `- Çalışan v0'ın kendi kaydına göre uygun (açık havuzları ve bekleme süreleriyle): ${pct(s.v0RecordedEligible, s.matched)}`,
    `- Çalışan sürümlerin gerçek kararları (liderin havuzunda o anda sanal pozisyon vardı ya da 10 dk içinde açtı): v0 ${pct(s.actual.scout.caught, s.leaderOpens)}, v1 ${pct(s.actual["scout-v1"].caught, s.leaderOpens)}`,
    `- v1'in reddettiği İlginç açılışlarının nedenleri: ${JSON.stringify(s.v1RejectReasons)}`, "",
    "## Sanal pozisyonlar (pencerede açılıp kapananlar)", "",
    "| | Karar | Açılan | Kapanan | Yatırılan (SOL) | Envanter sonucu (SOL) | Maliyet (SOL) | Tahmini fee (SOL) | Tahmini net (SOL) | Pozisyon başına net (0,1 SOL lotun %'si) | Yatırılan SOL başına net (%) | Kârlı | Medyan tutma (dk) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...Object.entries(V).map(([k, v]) => `| ${k === "scout" ? "v0" : k.replace("scout-", "")} | ${v.decisions} | ${v.opened} | ${v.closed} | ${v.lotSol} | ${v.invSol} | ${v.costSol} | ${v.feeEstSol} | ${v.netEstSol} | ${v.netEstPctOfLotPerPosition} | ${v.netEstPctPerSolCommitted} | ${v.winners} | ${v.medianHeldMin} |`),
    "", "## Gerçek fee ile (bin bazlı fee ölçer, açılıştan itibaren ölçülen pozisyonlar)", "",
    "Fee ölçer her sanal pozisyonun gerçek bin'lerdeki ikizini 5 sn'de bir okur. \"Net (kitap + gerçek fee)\" = kitabın envanter sonucu − maliyet + ölçülen fee. \"İkiz net\" = ikizin gerçek bin'lerdeki değeri − lot − maliyet (envanteri de zincirdeki bin'lerden ölçer). Yeniden başlatmadan sonra başlayan ölçümler (partial) dahil değil.", "",
    "| | Ölçülen | Yatırılan (SOL) | Tahmini fee (aynı pozisyonlar) | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net (SOL) | SOL başına (%) | Kârlı |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...Object.entries(V).map(([k, v]) => `| ${k === "scout" ? "v0" : k.replace("scout-", "")} | ${v.metered}/${v.closed} | ${v.meteredLotSol} | ${v.meteredFeeEstSol} | ${v.binFeeSol} | ${v.binNetSol} | ${v.binNetPctPerSolCommitted} | ${v.twinNetSol} | ${v.twinNetPctPerSolCommitted} | ${v.binWinners} |`),
    "", "## Liderle aynı havuz mu? (Scout'un sanal pozisyonları)", "",
    "\"Liderin havuzunda\" = liderlerden biri aynı havuzda bizim sanal açılışımızdan en çok 60 dk önce ya da 10 dk sonra pozisyon açmış. Diğerleri Scout'un kendi seçimi.", "",
    "| | Grup | Kapanan | Tahmini net (SOL) | SOL başına (%) | Ölçülen | Gerçek fee (SOL) | Net, kitap + gerçek fee (SOL) | SOL başına (%) | İkiz net SOL başına (%) |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...Object.entries(V).flatMap(([k, v]) => [["inLeaderPool", "liderin havuzunda"], ["scoutOnly", "sadece Scout"]].map(([g, label]) => { const x = v.byLeader[g]; return `| ${k === "scout" ? "v0" : k.replace("scout-", "")} | ${label} | ${x.closed} | ${x.netEstSol} | ${x.netEstPctPerSolCommitted} | ${x.metered} | ${x.binFeeSol} | ${x.binNetSol} | ${x.binNetPctPerSolCommitted} | ${x.twinNetPctPerSolCommitted} |`; })),
    ...(V["scout-v1x"] ? ["", "v1x, v1 ile aynı havuzları aynı anda seçer; tek fark skoru 0,98 ve üstü olana 3 lot, 0,95 ve üstü olana 2 lot açmasıdır. İki satır arasındaki fark lot büyütmenin etkisidir."] : []),
    "", "Fee tahmini kaba bir üst sınır değil, kaba bir ortalamadır: havuzun son 30 dk fee'si × bizim TVL payımız, sadece aktif bin aralığımızdayken. Tek bin'lik pozisyon aktif bin'deyken gerçekte TVL payından fazlasını alabilir; pilotun gerçek fee'leriyle kalibre edilmedi.",
  ];
  fs.writeFileSync(path.join(outDir, "SUMMARY.md"), md.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
