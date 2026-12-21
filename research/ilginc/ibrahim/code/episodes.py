#!/usr/bin/env python3
"""Group İlginç's actions into token episodes and compute their PnL from the wallet's own cash flows. No network.

Episode = one stretch of being in a token: starts with the first `open` in any pool of that token while the wallet
has no open position in it, ends when its last position closes. A reopen within REENTRY_GAP, or while the token
from the last close is not sold yet, continues the same episode (counted in `reentries`). Token sells (swaps) after the close are added to the
episode until the next open of the same token or SELL_WINDOW later. Failed txs on its pools count as costs.

PnL (SOL) = sum of `wallet_sol` over the episode's txs: SOL put in, SOL taken out, fees claimed, the token sold back
to SOL, tx fees and failed-tx fees. Exact once the position is closed and the token is sold; no price needed.
Status: closed (token sold), unsold (token left: PnL excludes its value), open (position still open; PnL = cash so
far, the LP value is not in it).

Fields: w, mint, name, pools, start, end, hold_min, status, positions, opens, adds, reduces, rebalances, fails,
first_sol (size of the first open), max_sol (peak net SOL that left the wallet into the token = capital at risk), add_sol (fresh SOL added after
the first open), fees_sol (SOL-side fees claimed), tok_left, pnl_sol, ret_pct (pnl / max_sol).
Output: data/derived/episodes/<W>.csv. Wallets: data/raw/live/_state/wallets.txt unless given.
Usage: python3 scripts/episodes.py [WALLET ...]
"""
import argparse
import csv
import glob
import json
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from common import DERIVED, RAW  # noqa: E402

ACTIONS = os.path.join(DERIVED, "actions")
OUT = os.path.join(DERIVED, "episodes")
SELL_WINDOW = 3600
REENTRY_GAP = 900      # s; a reopen of the same token within this (or while its token is unsold) continues the episode
COLS = ["w", "mint", "name", "pools", "start", "end", "hold_min", "status", "positions", "opens", "reentries", "adds",
        "reduces", "rebalances", "fails", "first_sol", "max_sol", "add_sol", "fees_sol", "tok_left", "pnl_sol",
        "ret_pct"]


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%d %H:%M:%S") if t else ""


def load(w):
    rows = []
    for p in sorted(glob.glob(os.path.join(ACTIONS, w, "*.jsonl"))):
        for line in open(p):
            rows.append(json.loads(line))
    order = {"open": 0, "close": 2, "swap": 3}   # same-slot txs: open first, close after removes, sells last
    rows.sort(key=lambda r: (r["slot"], order.get(r["kind"], 1), r["sig"]))
    return rows


def new_ep(w, mint, r):
    return {"w": w, "mint": mint, "name": r.get("name") or "", "pools": set(), "start": r["t"], "end": None,
            "open_pos": set(), "all_pos": set(), "opens": 0, "adds": 0, "reduces": 0, "rebalances": 0,
            "fails": 0, "first_sol": None, "principal": 0.0, "max_sol": 0.0, "add_sol": 0.0, "fees_sol": 0.0,
            "tok": 0.0, "tok_max": 0.0, "pnl": 0.0, "out": 0.0, "max_out": 0.0, "reentries": 0, "sigs": set()}


def unsold(ep):
    return ep["tok_max"] > 0 and abs(ep["tok"]) > 0.01 * ep["tok_max"]


def cash(ep, r):
    if r["sig"] in ep["sigs"]:          # a tx with two positions counts once
        return
    ep["sigs"].add(r["sig"])
    ep["pnl"] += r.get("wallet_sol") or 0
    ep["out"] -= r.get("wallet_sol") or 0       # SOL that left the wallet into this token, net
    ep["max_out"] = max(ep["max_out"], ep["out"])
    d = (r.get("wallet_tok") or {}).get(ep["mint"], 0)
    ep["tok"] += d
    ep["tok_max"] = max(ep["tok_max"], abs(ep["tok"]))


def episodes(w):
    rows = load(w)
    pool_mint = {}
    for r in rows:
        if r.get("pool") and r.get("mint") and r["kind"] != "swap":
            pool_mint[r["pool"]] = r["mint"]
    cur, closed, done = {}, {}, []     # mint -> running episode / last closed episode (still collecting sells)
    for r in rows:
        mint = r.get("mint") or pool_mint.get(r.get("pool"))
        if not mint:
            continue
        k = r["kind"]
        if k == "swap":
            ep = cur.get(mint) or closed.get(mint)
            if ep and (mint in cur or r["t"] - ep["end"] <= SELL_WINDOW):
                cash(ep, r)
            continue
        if k == "fail":
            ep = cur.get(mint) or closed.get(mint)
            if ep:
                ep["fails"] += 1
                cash(ep, r)
            continue
        if k == "open" and mint not in cur:
            prev = closed.pop(mint, None)
            if prev and (r["t"] - prev["end"] <= REENTRY_GAP or unsold(prev)):
                prev["end"] = None                      # re-entry: same episode
                prev["reentries"] += 1
                cur[mint] = prev
            else:
                if prev:
                    done.append(prev)
                cur[mint] = new_ep(w, mint, r)
        ep = cur.get(mint)
        if ep is None:                  # action on a position opened before the data starts
            continue
        ep["pools"].add(r.get("pool"))
        pos = r.get("position")
        ep["all_pos"].add(pos)
        if r.get("name"):
            ep["name"] = r["name"]
        sol_in, sol_out = r.get("sol_in") or 0, r.get("sol_out") or 0
        ep["principal"] += sol_in - sol_out
        ep["max_sol"] = max(ep["max_sol"], ep["principal"])
        ep["fees_sol"] += r.get("sol_fee") or 0
        if k == "open":
            ep["opens"] += 1
            ep["open_pos"].add(pos)
            if ep["first_sol"] is None:
                ep["first_sol"] = sol_in
            else:
                ep["add_sol"] += sol_in
        elif k == "add":
            ep["adds"] += 1
            ep["add_sol"] += max(0, r.get("net_sol") or 0)
        elif k == "reduce":
            ep["reduces"] += 1
        elif k == "rebalance":
            ep["rebalances"] += 1
        cash(ep, r)
        if k == "close":
            ep["open_pos"].discard(pos)
            if not ep["open_pos"]:
                ep["end"] = r["t"]
                closed[mint] = cur.pop(mint)
    done += list(closed.values()) + list(cur.values())
    out = []
    for ep in done:
        status = "open" if ep["end"] is None else "unsold" if unsold(ep) else "closed"
        end = ep["end"]
        out.append({"w": w, "mint": ep["mint"], "name": ep["name"], "pools": " ".join(sorted(p for p in ep["pools"] if p)),
                    "start": iso(ep["start"]), "end": iso(end),
                    "hold_min": round((end - ep["start"]) / 60, 1) if end else "", "status": status,
                    "positions": len(ep["all_pos"]), "opens": ep["opens"], "adds": ep["adds"],
                    "reduces": ep["reduces"], "rebalances": ep["rebalances"], "fails": ep["fails"],
                    "reentries": ep["reentries"], "first_sol": round(ep["first_sol"] or 0, 4),
                    "max_sol": round(ep["max_out"], 4),
                    "add_sol": round(ep["add_sol"], 4), "fees_sol": round(ep["fees_sol"], 4),
                    "tok_left": round(ep["tok"], 6), "pnl_sol": round(ep["pnl"], 6),
                    "ret_pct": round(100 * ep["pnl"] / ep["max_out"], 2) if ep["max_out"] >= 0.01 else ""})
    out.sort(key=lambda e: e["start"])
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wallets", nargs="*")
    a = ap.parse_args()
    ws = a.wallets or [l.split("#")[0].strip() for l in open(os.path.join(RAW, "live", "_state", "wallets.txt"))
                       if l.split("#")[0].strip()]
    os.makedirs(OUT, exist_ok=True)
    for w in ws:
        eps = episodes(w)
        with open(os.path.join(OUT, w + ".csv"), "w", newline="") as f:
            wr = csv.DictWriter(f, fieldnames=COLS)
            wr.writeheader()
            wr.writerows(eps)
        cl = [e for e in eps if e["status"] == "closed"]
        print("%s: %d episodes (closed %d, unsold %d, open %d), closed PnL %+.2f SOL" % (
            w[:4], len(eps), len(cl), sum(e["status"] == "unsold" for e in eps),
            sum(e["status"] == "open" for e in eps), sum(e["pnl_sol"] for e in cl)))


if __name__ == "__main__":
    main()
