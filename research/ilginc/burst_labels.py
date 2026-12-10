"""Label the leader's opens by the pool's tx activity before them (burst / very_busy / busy_steady /
active_low / quiet), from burst_counts.jsonl (burst_counts.mjs: pool tx count per minute, minute -60..+10
relative to the open; signatures only).

Rules, per open (minutes are relative to the open, minute -1 = the minute before):
  baseline mean = mean tx/min over minutes -60..-16; threshold thr = max(5, 4 * (baseline mean + 0.25))
  burst        : minute -1 or -2 has >= thr txs; the burst starts at the first minute of the run of
                 minutes (walking back from -1, at most to -45) with >= thr/2 txs
  very_busy    : the signature list was cut at the RPC page limit (more than ~1000 txs in the window)
  busy_steady  : no burst, baseline mean >= 5 tx/min
  active_low   : no burst, last 5 minutes mean >= 1 tx/min
  quiet        : otherwise

  python3 -I burst_labels.py <burst_counts.jsonl> [opens.csv] > labels.csv
opens.csv (optional, our opens table) adds the lot and time columns by signature.
"""
import csv
import json
import sys


def label(counts, truncated):
    c = {int(k): v for k, v in counts.items()}
    base = [c.get(m, 0) for m in range(-60, -15)]
    bmean = sum(base) / len(base)
    thr = max(5, 4 * (bmean + 0.25))
    recent = [c.get(m, 0) for m in range(-5, 0)]
    rec = sum(recent) / 5
    start = None
    if c.get(-1, 0) >= thr or c.get(-2, 0) >= thr:
        m = -1
        while m >= -45 and c.get(m, 0) >= thr / 2:
            m -= 1
        start = m + 1
    if truncated:
        kind = "very_busy"
    elif start is not None:
        kind = "burst"
    elif bmean >= 5:
        kind = "busy_steady"
    elif rec >= 1:
        kind = "active_low"
    else:
        kind = "quiet"
    return kind, start, bmean, rec, thr


def main():
    rows = [json.loads(l) for l in open(sys.argv[1])]
    opens = {}
    if len(sys.argv) > 2:
        opens = {r["signature"]: r for r in csv.DictReader(open(sys.argv[2]))}
    w = csv.writer(sys.stdout)
    w.writerow(["sig", "pool", "t_utc", "label", "burst_start_min", "baseline_tx_per_min", "last5_tx_per_min", "threshold",
                "truncated", "lot_sol", "position"] + [f"m{m}" for m in range(-60, 11)])
    for r in rows:
        kind, start, bmean, rec, thr = label(r["counts"], r.get("truncated"))
        o = opens.get(r["sig"], {})
        c = {int(k): v for k, v in r["counts"].items()}
        from datetime import datetime, timezone
        t = datetime.fromtimestamp(r["t"], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        w.writerow([r["sig"], r["pool"], t, kind, "" if start is None else start, f"{bmean:.3f}", f"{rec:.1f}", f"{thr:.2f}",
                    int(bool(r.get("truncated"))), o.get("lotSol", ""), o.get("position", "")] + [c.get(m, 0) for m in range(-60, 11)])


if __name__ == "__main__":
    main()
