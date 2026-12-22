#!/usr/bin/env python3
"""Which of the leader's token episodes make his money, and which of them does the pilot copy?

Inputs (one or more leader wallets, each as actions.jsonl.gz + episodes.csv from scale_run.sh), and the pilot's
per-position chain table (pilot_positions_week.csv: leader_position, net_onchain_sol, rent_created_sol,
rent_returned_sol, open_sol). Only closed episodes that start at or after --since are used.

Per episode: lot tier (first open: 1 / 2 / 7 SOL / other), SOL side (Y = the pilot can copy, X = SOL-USDC style,
the pilot skips), scaled (peak capital >= 2x the first lot), cash PnL (Ibrahim's pnl_sol: exact for closed
episodes) and fixed-lot PnL (pnl x first / peak: what one lot would have made if the lot had not been raised).
"Copied" = one of the episode's positions is a leader_position the pilot copied.

  python3 -I leader_vs_copy.py --since 2026-12-14T21:32:00Z --pilot PILOT.csv A1.jsonl.gz E1.csv [A2 E2 ...]
"""
import argparse
import csv
import gzip
import json
from collections import defaultdict
from datetime import datetime, timezone


def ts(s):
    s = s.strip().replace("Z", "+00:00")
    if "T" not in s:
        s = s.replace(" ", "T") + "+00:00"
    return datetime.fromisoformat(s).timestamp()


def tier(first):
    if 0.9 <= first <= 1.1:
        return "1 SOL"
    if 1.8 <= first <= 2.2:
        return "2 SOL"
    if 6.5 <= first <= 7.5:
        return "7 SOL"
    return "other"


def load(acts_p, eps_p, since):
    eps = []
    for r in csv.DictReader(open(eps_p)):
        if r["status"] != "closed" or float(r["first_sol"] or 0) <= 0 or ts(r["start"]) < since:
            continue
        e = dict(w=r["w"][:4], mint=r["mint"], name=r["name"], start=ts(r["start"]), end=ts(r["end"]),
                 first=float(r["first_sol"]), peak=float(r["max_sol"]), pnl=float(r["pnl_sol"]),
                 fees=float(r["fees_sol"]), hold=float(r["hold_min"]), positions=set(), sol_x=False)
        e["sol_x"] = e["name"].startswith("SOL-")
        eps.append(e)
    bym = defaultdict(list)
    for e in eps:
        bym[e["mint"]].append(e)
    for line in gzip.open(acts_p, "rt"):
        r = json.loads(line)
        if not r.get("ok") or not r.get("position") or r.get("kind") not in ("open", "add", "rebalance", "reduce", "close"):
            continue
        for e in bym.get(r.get("mint"), []):
            if e["start"] - 5 <= r["t"] <= e["end"] + 5:
                e["positions"].add(r["position"])
                break
    return eps


def table(title, groups):
    print("\n" + title)
    print("  %-26s %5s %9s %10s %8s %6s %9s" % ("", "n", "pnl SOL", "fixed-lot%", "per lot%", "win", "hold min"))
    for name, es in groups:
        if not es:
            continue
        pnl = sum(e["pnl"] for e in es)
        fixed = sum(e["pnl"] * e["first"] / max(e["peak"], e["first"]) for e in es)
        lots = sum(e["first"] for e in es)
        holds = sorted(e["hold"] for e in es)
        print("  %-26s %5d %+9.2f %+9.2f%% %+7.2f%% %5.0f%% %9.0f" % (
            name, len(es), pnl, 100 * fixed / lots, 100 * pnl / lots,
            100 * sum(1 for e in es if e["pnl"] > 0) / len(es), holds[len(holds) // 2]))


def capped(eps, cp):
    """Following his scaling up to m lots (MM_SCALE_MAX_MULT): pnl x min(peak, m x first) / peak per episode,
    i.e. the same return on a capped share of his peak capital. Rough: his return is not uniform over the
    episode (later lots enter at other prices), and his adds are counted although the pilot mirrors only
    extra opens. SOL-X episodes left out (the pilot cannot copy them)."""
    def est(es, m):
        lots = sum(e["first"] for e in es)
        cap = sum(e["pnl"] * min(e["peak"], m * e["first"]) / max(e["peak"], e["first"]) for e in es)
        capital = sum(min(e["peak"], m * e["first"]) for e in es)
        return cap, 100 * cap / lots if lots else 0, 100 * cap / capital if capital else 0
    print("\nfollowing his scaling up to m lots (estimate; SOL is Y only)")
    print("  %-26s %5s %10s %10s %12s" % ("", "m", "pnl SOL", "per lot%", "per SOL in%"))
    for name, es in (("all, SOL is Y", [e for e in eps if not e["sol_x"]]), ("copied by the pilot", cp)):
        for m in (1, 2, 3, 5, 1e9):
            cap, per_lot, per_sol = est(es, m)
            print("  %-26s %5s %+10.2f %+9.2f%% %+11.2f%%" % (name, "all" if m > 100 else m, cap, per_lot, per_sol))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", required=True)
    ap.add_argument("--pilot", required=True)
    ap.add_argument("pairs", nargs="+")
    a = ap.parse_args()
    since = ts(a.since)
    eps = []
    for i in range(0, len(a.pairs), 2):
        eps += load(a.pairs[i], a.pairs[i + 1], since)
    ours = {}
    for r in csv.DictReader(open(a.pilot)):
        if r.get("leader_position") and r["status"] == "closed":
            ex = float(r["net_onchain_sol"]) + float(r["rent_created_sol"] or 0) - float(r["rent_returned_sol"] or 0)
            ours[r["leader_position"]] = (ex, -float(r["open_sol"]) - float(r["rent_created_sol"] or 0))
    for e in eps:
        hit = [ours[p] for p in e["positions"] if p in ours]
        e["copied"] = bool(hit)
        e["ours"] = sum(h[0] for h in hit)
        e["our_lot"] = sum(h[1] for h in hit)
        e["scaled"] = e["peak"] >= 2 * e["first"]
    print("closed leader episodes since %s: %d (wallets %s)" % (
        a.since, len(eps), ", ".join(sorted({e["w"] for e in eps}))))
    print("fixed-lot%% = pnl x first/peak over sum of first lots; per lot%% = cash pnl over sum of first lots")
    table("by lot tier", [(t, [e for e in eps if tier(e["first"]) == t]) for t in ("1 SOL", "2 SOL", "7 SOL", "other")])
    table("by SOL side", [("SOL is Y (pilot can copy)", [e for e in eps if not e["sol_x"]]),
                          ("SOL is X (pilot skips)", [e for e in eps if e["sol_x"]])])
    table("by scaling", [("scaled (peak >= 2 lots)", [e for e in eps if e["scaled"]]),
                         ("not scaled", [e for e in eps if not e["scaled"]])])
    table("copied by the pilot or not", [("copied", [e for e in eps if e["copied"]]),
                                         ("not copied, SOL is Y", [e for e in eps if not e["copied"] and not e["sol_x"]]),
                                         ("not copied, SOL is X", [e for e in eps if not e["copied"] and e["sol_x"]])])
    cp = [e for e in eps if e["copied"]]
    if cp:
        lead = sum(e["pnl"] * e["first"] / max(e["peak"], e["first"]) for e in cp) / sum(e["first"] for e in cp)
        us = sum(e["ours"] for e in cp) / max(1e-9, sum(e["our_lot"] for e in cp))
        print("\ncopied episodes: leader fixed-lot %+.2f%% per lot vs our copies (ex rent) %+.2f%% per SOL in (%d episodes, %d copies)"
              % (100 * lead, 100 * us, len(cp), sum(1 for e in cp for p in e["positions"] if p in ours)))
        table("copied, by lot tier", [(t, [e for e in cp if tier(e["first"]) == t]) for t in ("1 SOL", "2 SOL", "7 SOL", "other")])
    capped(eps, cp)
    top = sorted(eps, key=lambda e: -e["pnl"])[:10]
    print("\ntop 10 episodes by leader cash pnl:")
    for e in top:
        print("  %-5s %-18s first %5.2f peak %6.2f pnl %+7.2f hold %6.0f min %s%s" % (
            e["w"], e["name"][:18], e["first"], e["peak"], e["pnl"], e["hold"], "copied" if e["copied"] else "",
            " SOL-X" if e["sol_x"] else ""))


if __name__ == "__main__":
    main()
