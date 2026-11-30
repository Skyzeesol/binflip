import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { latestBefore, thresholdCost, combinedCost, thresholdTable, toCsv, fullScout, verdict, WSOL } from "./opens_table.mjs";
import { rankUniverse } from "../../apps/mm/dist/scout.js";

const here = path.dirname(new URL(import.meta.url).pathname);

test("latestBefore: the newest record at or before t, never after, never too old", () => {
  const recs = [{ t: 100 }, { t: 200 }, { t: 300 }];
  assert.equal(latestBefore(recs, 250, 1000).t, 200);
  assert.equal(latestBefore(recs, 300, 1000).t, 300);
  assert.equal(latestBefore(recs, 50, 1000), null);
  assert.equal(latestBefore(recs, 250, 10), null); // 50 old > 10
});

test("threshold cost: missed opens and removed others per period; unknown values are not counted as misses", () => {
  const rows = [
    { period: "train", chosen: { tvl: 5000 }, others: [{ tvl: 100 }, { tvl: 9000 }, {}] },
    { period: "test", chosen: { tvl: 2000 }, others: [{ tvl: 1000 }, { tvl: 4000 }] },
    { period: "test", chosen: {}, others: [{ tvl: 10 }] },
  ];
  assert.deepEqual(thresholdCost(rows, "tvl", 3000, "train"), { n: 1, known: 1, missed: 0, missedPct: 0, others: 3, othersKnown: 2, removed: 1, removedPct: 50 });
  assert.deepEqual(thresholdCost(rows, "tvl", 3000, "test"), { n: 2, known: 1, missed: 1, missedPct: 100, others: 3, othersKnown: 3, removed: 2, removedPct: 66.7 });
  // combined (scout semantics): a missing value fails
  assert.deepEqual(combinedCost(rows, { tvl: 3000 }, "test"), { n: 2, missed: 2, missedPct: 100, others: 3, removed: 2, removedPct: 66.7 });
  const t = thresholdTable(rows, ["tvl"])[0];
  assert.equal(t.trainMin, 5000);
  assert.equal(t.min, 2000);
  assert.equal(t.missingPct, 33.3);
  assert.equal(t.trainMin_testMissed, 1); // the train minimum misses the test open at 2000
});

test("CSV marks missing values as bilinmiyor", () => {
  assert.equal(toCsv([{ a: 1, b: undefined, c: "x,y" }], ["a", "b", "c"]), "a,b,c\n1,bilinmiyor,\"x,y\"\n");
});

test("end to end on a real İlginç open: only pre-open data is used; a later snapshot never leaks in", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opens-"));
  const out = path.join(dir, "out");
  const tx = JSON.parse(fs.readFileSync(path.join(here, "test/fixtures/ilginc_open_tx.json"), "utf8"));
  const T = tx.blockTime * 1000;
  const POOL = "8W4qk5sGUpMkj76trXzhExtrjkkrUVWygcMkKWWZyHdj";
  const gz = (name, objs) => fs.writeFileSync(path.join(dir, name), Buffer.concat(objs.map((o) => zlib.gzipSync(JSON.stringify(o) + "\n"))));
  gz("tx.2026112600.jsonl.gz", [tx]);
  const pool = (a, tvl, v30, ageH, y = WSOL) => ({ a, n: a + "-SOL", y, bs: 100, bf: 1, df: 1.2, tvl, mc: 1e6, h: 500, c: T - ageH * 3.6e6, v: { "30m": v30, "1h": v30 * 2 }, f: { "30m": v30 / 100 }, ftr: { "30m": 0.5 } });
  gz("universe.2026112600.jsonl.gz", [
    { t: T - 60_000, pools: [pool(POOL, 5000, 4000, 2), pool("O1", 1000, 100, 5), pool("O2", 9000, 9000, 30), pool("O3", 4000, 2000, 0.5), pool("USDCPOOL", 1, 1, 1, "USDC")] },
    { t: T + 30_000, pools: [pool(POOL, 777, 777, 2)] }, // AFTER the open: must not be used
  ]);
  gz("dex.2026112600.jsonl.gz", [
    { t: T - 50_000, kind: "universe", pairs: [{ a: POOL, v: { m5: 10, h1: 300 }, tx: { m5: { buys: 7, sells: 3 } }, pc: { m5: -1.5 }, liq: 4900, mc: 1e6 }] },
    { t: T + 40_000, kind: "universe", pairs: [{ a: POOL, v: { m5: 99999 } }] },
  ]);
  gz("pool.2026112600.jsonl.gz", [
    { t: T - 4000, slot: tx.slot - 10, pools: { [POOL]: [-570, 12345, -571, 0] } },
    { t: T - 1000, slot: tx.slot, pools: { [POOL]: [-560, 99, -571, 0] } }, // same slot as the open: NOT before it
  ]);
  execFileSync(process.execPath, [path.join(here, "opens_table.mjs"), dir, out], { stdio: "pipe" });
  const [hdr, row] = fs.readFileSync(path.join(out, "opens.csv"), "utf8").trim().split("\n").map((l) => l.split(","));
  const r = Object.fromEntries(hdr.map((h, i) => [h, row[i]]));
  assert.equal(r.snapshotStatus, "matched");
  assert.equal(r.snapshotAgeSec, "60");
  assert.equal(r.tvl, "5000"); // not 777 from the later snapshot
  assert.equal(r["vol_30m"], "4000");
  assert.equal(r["vol_1h"], "8000");
  assert.equal(r.dexAgeSec, "50");
  assert.equal(r["dexVol_m5"], "10"); // not 99999
  assert.equal(r["dexBuys_m5"], "7");
  assert.equal(r.volatilityAccumulator, "12345");
  assert.equal(r.activeBinPreOpen, "-570"); // observed before the open (by slot)
  assert.equal(r.activeBinTx, "-571"); // read from the open itself
  assert.equal(r.snapshotTime, "kesin"); // started 60 s before the open
  assert.equal(r.dexTime, "belirsiz"); // the DexScreener request started 50 s before, no end time recorded
  assert.equal(r.mintY, WSOL);
  assert.equal(r.scoutV0, "gecer");
  assert.equal(r.lotSol, "1");
  assert.equal(r.timeIstanbul.length, 19);
  const cov = JSON.parse(fs.readFileSync(path.join(out, "coverage.json"), "utf8"));
  assert.equal(cov.opensTotal, 1);
  assert.equal(cov.opensMatched, 1);
  assert.equal(cov.views.A_all.medianOthers, 3); // O1..O3; the USDC pool and the chosen one are not "others"
  // three thresholds together: the chosen pool passes; O1 (tvl, volume), O3 (age, volume 2000) fail, O2 passes
  const c = cov.scout.A_all.three_together;
  assert.equal(c.train.missed + c.test.missed, 0);
  assert.equal(c.train.removed + c.test.removed, 2);
});

test("a snapshot whose last page arrived AFTER the open is not known at the open; a round started < 60 s before without an end time is 'belirsiz'", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opens2-"));
  const out = path.join(dir, "out");
  const tx = JSON.parse(fs.readFileSync(path.join(here, "test/fixtures/ilginc_open_tx.json"), "utf8"));
  const T = tx.blockTime * 1000;
  const POOL = "8W4qk5sGUpMkj76trXzhExtrjkkrUVWygcMkKWWZyHdj";
  const gz = (name, objs) => fs.writeFileSync(path.join(dir, name), Buffer.concat(objs.map((o) => zlib.gzipSync(JSON.stringify(o) + "\n"))));
  const pool = (tvl) => ({ a: POOL, n: "P-SOL", y: WSOL, bs: 100, tvl, c: T - 9e6, v: { "30m": 5000 }, ftr: { "30m": 0.5 } });
  gz("tx.2026112600.jsonl.gz", [tx]);
  gz("universe.2026112600.jsonl.gz", [
    { t: T - 200_000, tEnd: T - 190_000, pools: [pool(1111)] }, // known 190 s before
    { t: T - 20_000, tEnd: T + 5_000, pools: [pool(2222)] }, // started before, finished AFTER the open
  ]);
  execFileSync(process.execPath, [path.join(here, "opens_table.mjs"), dir, out], { stdio: "pipe" });
  const [hdr, row] = fs.readFileSync(path.join(out, "opens.csv"), "utf8").trim().split("\n").map((l) => l.split(","));
  const r = Object.fromEntries(hdr.map((h, i) => [h, row[i]]));
  assert.equal(r.tvl, "1111");
  assert.equal(r.snapshotTime, "kesin");
  // without end times: a round that started 20 s before the open is used but flagged
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "opens3-"));
  fs.copyFileSync(path.join(dir, "tx.2026112600.jsonl.gz"), path.join(dir2, "tx.2026112600.jsonl.gz"));
  fs.writeFileSync(path.join(dir2, "universe.2026112600.jsonl.gz"), zlib.gzipSync(JSON.stringify({ t: T - 20_000, pools: [pool(3333)] }) + "\n"));
  execFileSync(process.execPath, [path.join(here, "opens_table.mjs"), dir2, path.join(dir2, "out")], { stdio: "pipe" });
  const [h2, r2] = fs.readFileSync(path.join(dir2, "out", "opens.csv"), "utf8").trim().split("\n").map((l) => l.split(","));
  const q = Object.fromEntries(h2.map((h, i) => [h, r2[i]]));
  assert.equal(q.tvl, "3333");
  assert.equal(q.snapshotTime, "belirsiz");
  const cov = JSON.parse(fs.readFileSync(path.join(dir2, "out", "coverage.json"), "utf8"));
  assert.equal(cov.views.A_certain.opens, 0);
});

test("full Scout v0: a rule failed for lack of data is told apart from a value below the rule", () => {
  const now = Date.parse("2026-11-28T12:00:00Z");
  const base = { y: WSOL, bs: 100, tvl: 50_000, c: now - 48 * 3.6e6, v: { "30m": 20_000 }, ftr: { "30m": 0.1 } };
  const ok = fullScout(rankUniverse, { a: "C", ...base }, [{ a: "O1", ...base, tvl: 10 }, { a: "O2", ...base }], now);
  assert.deepEqual({ pass: ok.pass, othersN: ok.othersN, othersRemoved: ok.othersRemoved }, { pass: true, othersN: 2, othersRemoved: 1 });
  const missing = fullScout(rankUniverse, { a: "C", ...base, v: {} }, [], now);
  assert.deepEqual({ pass: missing.pass, missingOnly: missing.missingOnly, reasons: missing.reasons }, { pass: false, missingOnly: true, reasons: ["volume_low"] });
  const below = fullScout(rankUniverse, { a: "C", ...base, v: { "30m": 10 } }, [], now);
  assert.equal(below.missingOnly, false);
  assert.equal(verdict(30, 3, 0), "tutarli");
  assert.equal(verdict(30, 20, 0), "fazla_eliyor");
  assert.equal(verdict(10, 0, 0), "veri_yetersiz");
});
