import fs from "node:fs";
import path from "node:path";

/**
 * Summary of closed copies from the service's own `position_result` records (live.<day>.jsonl),
 * without a chain pull. Run inside the service container:
 *   docker compose -f docker-compose.mm.yml exec mm node apps/mm/dist/results.js [days=7]
 * Only complete results are summed (see LiveMm.processResults); unsold token is not valued.
 */
export interface ResultRow {
  complete: boolean;
  closedAt: number;
  holdSec: number | null;
  moves: number;
  lotLamports: string;
  netLamports: string;
  netExRentLamports: string;
  feeLamports: string;
  unsold: string;
}

export interface ResultSummary {
  key: string;
  copies: number;
  incomplete: number;
  wins: number;
  netSol: number;
  netExRentSol: number;
  feesSol: number;
  /** netExRent per SOL of lot (copies × lot) */
  perLotPct: number;
  avgHoldMin: number | null;
  avgMoves: number;
  withUnsold: number;
}

const sol = (v: string) => Number(BigInt(v)) / 1e9;

export function summarize(rows: ResultRow[], keyOf: (r: ResultRow) => string): ResultSummary[] {
  const groups = new Map<string, ResultRow[]>();
  for (const r of rows) {
    const k = keyOf(r);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, all]) => {
    const rs = all.filter((r) => r.complete);
    const lot = rs.reduce((a, r) => a + sol(r.lotLamports), 0);
    const ex = rs.reduce((a, r) => a + sol(r.netExRentLamports), 0);
    const holds = rs.map((r) => r.holdSec).filter((h): h is number => h !== null);
    return {
      key,
      copies: rs.length,
      incomplete: all.length - rs.length,
      wins: rs.filter((r) => BigInt(r.netExRentLamports) > 0n).length,
      netSol: rs.reduce((a, r) => a + sol(r.netLamports), 0),
      netExRentSol: ex,
      feesSol: rs.reduce((a, r) => a + sol(r.feeLamports), 0),
      perLotPct: lot > 0 ? (100 * ex) / lot : 0,
      avgHoldMin: holds.length ? holds.reduce((a, h) => a + h, 0) / holds.length / 60 : null,
      avgMoves: rs.length ? rs.reduce((a, r) => a + r.moves, 0) / rs.length : 0,
      withUnsold: rs.filter((r) => BigInt(r.unsold) > 0n).length,
    };
  });
}

/** position_result records of the last `days` daily files in `dir`. */
export function readResults(dir: string, days: number, now = Date.now()): ResultRow[] {
  if (!fs.existsSync(dir)) return [];
  const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const files = fs.readdirSync(dir).filter((f) => /^live\.\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(5, 15) >= since).sort();
  const out: ResultRow[] = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line.includes('"position_result"')) continue;
      try {
        const r = JSON.parse(line) as ResultRow & { kind: string };
        if (r.kind === "position_result") out.push(r);
      } catch { /* a torn last line */ }
    }
  }
  return out;
}

function table(title: string, s: ResultSummary[]): string {
  const f = (x: number, d = 4) => x.toFixed(d);
  const lines = [title, "key         copies  wins  net_sol   net_ex_rent  fees_sol  per_lot%  hold_min  moves  unsold  incomplete"];
  for (const r of s) {
    lines.push(`${r.key.padEnd(11)} ${String(r.copies).padStart(6)} ${String(r.wins).padStart(5)}  ${f(r.netSol).padStart(8)}  ${f(r.netExRentSol).padStart(11)}  ${f(r.feesSol, 5).padStart(8)}  ${f(r.perLotPct, 2).padStart(8)}  ${(r.avgHoldMin === null ? "-" : f(r.avgHoldMin, 0)).padStart(8)}  ${f(r.avgMoves, 1).padStart(5)}  ${String(r.withUnsold).padStart(6)}  ${String(r.incomplete).padStart(10)}`);
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href) {
  const dir = process.env.MM_OUT_DIR ?? "mm-data";
  const days = Number(process.argv[2] ?? 7);
  const rows = readResults(dir, days);
  if (!rows.length) {
    console.log(`no position_result records in ${dir} for the last ${days} days`);
  } else {
    console.log(table("by day (UTC, close time)", summarize(rows, (r) => new Date(r.closedAt * 1000).toISOString().slice(0, 10))));
    console.log();
    console.log(table("total", summarize(rows, () => "all")));
  }
}
