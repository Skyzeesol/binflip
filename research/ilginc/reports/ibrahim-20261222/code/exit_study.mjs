// Exit study (H5–H7) on the leader's closed positions: would an exit rule have done better than
// holding until the leader's own close? Input: data/pnl-paths.jsonl (pnl.mjs): per position its
// path [t, pnl % of capital incl. fees, fee % of capital, token share % of value, active bin],
// sampled at the position's own events (opens, moves, claims, close).
//
// Rules (first point where it fires, at least MIN_AGE_MIN after the open):
//   H5 fee production drops: fee % gained over the last W minutes, per hour, < r × the average per
//      hour since the open (and the open is at least W minutes old).
//   H6 token inventory grows: token share >= s % at every point for at least D minutes.
//   H7 cost-inclusive result deteriorates: pnl % (incl. fees) is d points below its peak so far.
// For every trigger: exit value = pnl % at the trigger − exit cost (selling the token share at
// SLIP %); hold value = pnl % at the leader's close. benefit = exit − hold (> 0: the exit was better).
// Parameters are chosen on TRAIN (earlier half by open time) and checked unchanged on TEST.
//
//   node exit_study.mjs [data/pnl-paths.jsonl] [out dir]
import fs from "node:fs";
import path from "node:path";

export const MIN_AGE_MIN = 10;
export const SLIP_PCT = 1; // cost of selling the token part at exit, % of that part
export const GRID = {
  H5: [10, 25, 50].flatMap((r) => [30, 60].map((W) => ({ r: r / 100, W }))),
  H6: [80, 95].flatMap((s) => [15, 30, 60].map((D) => ({ s, D }))),
  H7: [3, 5, 10].map((d) => ({ d })),
};

/** First trigger point of a rule on one path, or null. */
export function trigger(rule, prm, pos) {
  const p = pos.path.filter((x) => x[1] != null);
  if (p.length < 2) return null;
  const t0 = pos.t0;
  let peak = -Infinity, tokSince = null;
  for (let i = 0; i < p.length - 1; i++) { // the last point is the leader's close itself
    const [t, pnl, fee, tok] = p[i];
    peak = Math.max(peak, pnl);
    const ageMin = (t - t0) / 60;
    if (tok != null && tok >= (prm.s ?? 101)) tokSince ??= t; else tokSince = null;
    if (ageMin < MIN_AGE_MIN) continue;
    if (rule === "H5" && ageMin >= prm.W) {
      // fee % at (t − W): the last point at or before it
      const back = [...p.slice(0, i + 1)].reverse().find((x) => x[0] <= t - prm.W * 60);
      if (back && fee != null && back[2] != null) {
        const recent = (fee - back[2]) / ((t - back[0]) / 3600);
        const avg = fee / ((t - t0) / 3600);
        if (avg > 0 && recent < prm.r * avg) return { i, t, pnl, tok: tok ?? 0 };
      }
    }
    if (rule === "H6" && tokSince != null && (t - tokSince) / 60 >= prm.D) return { i, t, pnl, tok: tok ?? 0 };
    if (rule === "H7" && peak - pnl >= prm.d) return { i, t, pnl, tok: tok ?? 0 };
  }
  return null;
}

/** Benefit of exiting at the trigger vs holding to the leader's close (percentage points of capital). */
export function benefit(trig, pos) {
  const final = pos.path.filter((x) => x[1] != null).at(-1)[1];
  const exit = trig.pnl - (trig.tok / 100) * (100 + trig.pnl) * (SLIP_PCT / 100);
  return exit - final;
}

export function evaluate(rule, prm, positions) {
  const b = [];
  for (const pos of positions) { const tr = trigger(rule, prm, pos); if (tr) b.push(benefit(tr, pos)); }
  const s = [...b].sort((x, y) => x - y);
  const sum = b.reduce((a, x) => a + x, 0);
  return {
    positions: positions.length, triggered: b.length, triggeredPct: positions.length ? +((100 * b.length) / positions.length).toFixed(1) : 0,
    meanBenefit: b.length ? +(sum / b.length).toFixed(2) : null, medianBenefit: s.length ? +s[Math.floor(s.length / 2)].toFixed(2) : null,
    exitBetterPct: b.length ? +((100 * b.filter((x) => x > 0).length) / b.length).toFixed(1) : null,
    totalBenefitPerPosition: positions.length ? +(sum / positions.length).toFixed(3) : 0, // over ALL positions (untriggered = 0)
  };
}

async function main() {
  const file = process.argv[2] ?? "data/pnl-paths.jsonl";
  const out = process.argv[3] ?? "data/exit-study";
  const all = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((p) => p.path?.length >= 2).sort((a, b) => a.t0 - b.t0);
  const split = all[Math.floor(all.length / 2)].t0;
  const train = all.filter((p) => p.t0 < split), test = all.filter((p) => p.t0 >= split);
  const res = { file, positions: all.length, train: train.length, test: test.length, split: new Date(split * 1000).toISOString(), slipPct: SLIP_PCT, minAgeMin: MIN_AGE_MIN, rules: {} };
  for (const [rule, grid] of Object.entries(GRID)) {
    const rows = grid.map((prm) => ({ prm, train: evaluate(rule, prm, train), test: evaluate(rule, prm, test) }));
    // choose on TRAIN: the best mean benefit over all positions, among settings that fire on >= 20 positions
    const ok = rows.filter((r) => r.train.triggered >= 20);
    const best = (ok.length ? ok : rows).reduce((a, r) => (r.train.totalBenefitPerPosition > a.train.totalBenefitPerPosition ? r : a));
    res.rules[rule] = { chosenOnTrain: best.prm, train: best.train, test: best.test, grid: rows };
  }
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "exit_study.json"), JSON.stringify(res, null, 1));
  const md = [`# Çıkış çalışması (H5–H7), liderin kapanmış pozisyonları`, "", `${all.length} pozisyon (eğitim ${train.length} / test ${test.length}, ayrım ${res.split}); çıkış maliyeti: token payının %${SLIP_PCT}'i; açılıştan ilk ${MIN_AGE_MIN} dk tetik yok.`, "", "Fayda = tetikte çıkmanın sonucu − liderin kapanışına kadar tutmanın sonucu (sermayenin yüzde puanı; > 0 ise çıkış daha iyi).", "", "| Kural | Eğitimde seçilen | Test: tetiklenen | Test: çıkış daha iyi | Test: ort. fayda (tetiklenen) | Test: medyan | Test: pozisyon başına toplam fayda |", "|---|---|---|---|---|---|---|"];
  for (const [rule, r] of Object.entries(res.rules)) md.push(`| ${rule} | ${JSON.stringify(r.chosenOnTrain)} | ${r.test.triggered}/${r.test.positions} (%${r.test.triggeredPct}) | %${r.test.exitBetterPct} | ${r.test.meanBenefit} | ${r.test.medianBenefit} | ${r.test.totalBenefitPerPosition} |`);
  md.push("", "## Bütün ayarlar (eğitim → test, pozisyon başına toplam fayda)", "");
  for (const [rule, r] of Object.entries(res.rules)) for (const g of r.grid) md.push(`- ${rule} ${JSON.stringify(g.prm)}: eğitim ${g.train.totalBenefitPerPosition} (tetik %${g.train.triggeredPct}, daha iyi %${g.train.exitBetterPct}) → test ${g.test.totalBenefitPerPosition} (tetik %${g.test.triggeredPct}, daha iyi %${g.test.exitBetterPct})`);
  fs.writeFileSync(path.join(out, "SUMMARY.md"), md.join("\n") + "\n");
  // per-position table: every position × every setting in the grid (untriggered rows included)
  const csv = ["rule,setting,set,position,pool,t_open_utc,t_close_utc,triggered,t_trigger_utc,pnl_at_trigger_pct,token_share_at_trigger_pct,exit_pct_after_cost,pnl_at_close_pct,benefit_pp"];
  const iso = (t) => new Date(t * 1000).toISOString();
  for (const [rule, grid] of Object.entries(GRID)) for (const prm of grid) for (const pos of all) {
    const set = pos.t0 < split ? "train" : "test";
    const final = pos.path.filter((x) => x[1] != null).at(-1)[1];
    const tr = trigger(rule, prm, pos);
    const exit = tr ? tr.pnl - (tr.tok / 100) * (100 + tr.pnl) * (SLIP_PCT / 100) : null;
    const f3 = (x) => (x == null ? "" : x.toFixed(3));
    csv.push([rule, JSON.stringify(prm).replace(/,/g, ";"), set, pos.position, pos.pool, iso(pos.t0), iso(pos.tClose ?? pos.path.at(-1)[0]), tr ? 1 : 0, tr ? iso(tr.t) : "", f3(tr?.pnl), f3(tr?.tok), f3(exit), f3(final), tr ? f3(exit - final) : ""].join(","));
  }
  fs.writeFileSync(path.join(out, "exit_per_position.csv"), csv.join("\n") + "\n");
  console.log(md.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
