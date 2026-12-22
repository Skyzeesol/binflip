"""Usage: python3 -I pilot_positions.py <dir>
Pilot positions with on-chain net, matched to the leader's position.
Inputs in <dir>: bot_all.json (chain/botscan.mjs), deltas_all.json (chain/deltas.mjs),
bviq_oc.json (BviQ opens/closes from Ibrahim's actions), pairs*.json (leader matches: pairs9b.json for 9BeSx,
pairs_<label>.json from chain/leader_lag.mjs). bviq_oc.json and pairs9b.json are in data/pilot/.
Output: <dir>/ans/pilot/pilot_positions.csv + pilot_txs.csv
"""
import csv, glob, json, os, sys
from datetime import datetime, timezone

S = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))  # dir with the inputs; output goes to <dir>/ans/pilot
WSOL = "So11111111111111111111111111111111111111112"
txs = json.load(open(f"{S}/bot_all.json"))
dl = json.load(open(f"{S}/deltas_all.json"))
oc = json.load(open(f"{S}/bviq_oc.json"))
pairs = []
for f in sorted(glob.glob(f"{S}/pairs*.json")):
    for q in json.load(open(f)):
        q.setdefault("leader", "9BeSx" if f.endswith("pairs9b.json") else "")
        pairs.append(q)
iso = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

pos = {}  # position -> dict
order = []
for x in txs:
    d = dl.get(x["sig"])
    if d is None:
        continue
    x["d"] = d
    names = {e["name"] for e in x["evs"]}
    ps = {e["position"] for e in x["evs"] if e["position"]}
    for p in ps:
        if p not in pos:
            pool = next(e["pool"] for e in x["evs"] if e["position"] == p)
            pos[p] = {"position": p, "pool": pool, "txs": [], "t_open": None, "t_close": None, "mint": None, "failed": []}
            order.append(p)
        r = pos[p]
        kind = "open" if "PositionCreate" in names else "close" if "PositionClose" in names else "move" if "Rebalancing" in names else "other"
        if kind == "open":
            r["t_open"] = x["t"]
        if kind == "close":
            r["t_close"] = x["t"]
        r["txs"].append((kind, x))
        for m in d["tok"]:
            if m != WSOL:
                r["mint"] = m

# failed txs and unlinked txs
by_pool = {}
for p in order:
    by_pool.setdefault(pos[p]["pool"], []).append(pos[p])
sales, unlinked = [], []
for x in txs:
    if "d" not in x or any(e["position"] for e in x["evs"]):
        continue
    if x["err"]:
        # attribute to the position of that pool open at that time
        for r in by_pool.get(x["pools"][0] if x["pools"] else "", []):
            if r["t_open"] and r["t_open"] <= x["t"] <= (r["t_close"] or 1e12):
                r["failed"].append(x)
                break
        else:
            unlinked.append(("failed_unlinked", x))
        continue
    tok = {m: int(v) for m, v in x["d"]["tok"].items() if m != WSOL}
    if any(v < 0 for v in tok.values()) and x["d"]["sol"] > 0:
        sales.append(x)
    else:
        unlinked.append(("other", x))

# a sale goes to the latest position of that mint closed at or before it
for s in sales:
    m = next(k for k, v in s["d"]["tok"].items() if k != WSOL and int(v) < 0)
    cands = [pos[p] for p in order if pos[p]["mint"] == m and pos[p]["t_close"] and pos[p]["t_close"] <= s["t"]]
    if cands:
        cands[-1].setdefault("sales", []).append(s)
    else:
        unlinked.append(("sale_unlinked", s))

# leader matching
lopens = oc["opens"]
lclose = {c["position"]: c for c in oc["closes"]}
lot = {o["position"]: o["sol_in"] for o in oc["opens"]}
p9 = {}
for q in pairs:
    if q.get("bp") and q.get("lp"):
        p9[q["bp"]] = q


def match(r):
    if r["position"] in p9:
        q = p9[r["position"]]
        return q.get("lp"), q["leader"], q["t"] - q["lt"], q.get("lsig", "")
    best = None
    for o in lopens:
        if o["pool"] == r["pool"] and r["t_open"] and 0 <= r["t_open"] - o["t"] <= 120:
            if best is None or o["t"] > best["t"]:
                best = o
    if best:
        return best["position"], "BviQ", r["t_open"] - best["t"], best.get("sig", "")
    if r["t_open"] and 1796675400 <= r["t_open"] < 1796766600:  # after Ibrahim's BviQ data ends (12-07 20:30), before 9BeSx
        return "", "BviQ (after data end)", None, ""
    return None, None, None, ""


rows, txrows = [], []
for p in order:
    r = pos[p]
    sol = lambda xs: sum(x["d"]["sol"] for x in xs)
    open_tx = [x for k, x in r["txs"] if k == "open"]
    moves = [x for k, x in r["txs"] if k == "move"]
    close = [x for k, x in r["txs"] if k == "close"]
    other = [x for k, x in r["txs"] if k == "other"]
    sl = r.get("sales", [])
    allx = [x for _, x in r["txs"]] + r["failed"] + sl
    fees = sum(x["d"]["fee"] for x in allx)
    rent_paid = sum(x["d"]["newRent"] for x in open_tx + moves)
    rent_back = sum(x["d"]["closedBack"] for x in close)
    m = r["mint"]
    tok_pos = sum(int(x["d"]["tok"].get(m, 0)) for _, x in r["txs"]) if m else 0
    tok_sold = -sum(int(x["d"]["tok"].get(m, 0)) for x in sl) if m else 0
    dec = None
    for x in allx:
        if m and m in x["d"]["dec"]:
            dec = x["d"]["dec"][m]
    lp, leader, lag, lsig = match(r)
    net = sol(allx)
    rows.append({
        "position": p, "pool": r["pool"], "mint": m or "", "t_open_utc": iso(r["t_open"]) if r["t_open"] else "",
        "t_close_utc": iso(r["t_close"]) if r["t_close"] else "", "status": "closed" if r["t_close"] else ("open_failed" if all(x["err"] for _, x in r["txs"]) else "open"),
        "open_sol": sol(open_tx) / 1e9, "moves": len(moves), "moves_sol": sol(moves) / 1e9, "close_sol": sol(close) / 1e9,
        "other_sol": sol(other) / 1e9, "failed_txs": len(r["failed"]), "failed_fee_sol": sol(r["failed"]) / 1e9,
        "sales": len(sl), "sale_proceeds_sol": sol(sl) / 1e9, "tx_fees_sol": fees / 1e9,
        "rent_created_sol": rent_paid / 1e9, "rent_returned_sol": rent_back / 1e9,
        "token_out_of_position_raw": tok_pos, "token_sold_raw": tok_sold, "token_left_raw": tok_pos - tok_sold, "token_decimals": dec if dec is not None else "",
        "net_onchain_sol": net / 1e9, "leader": leader or "", "leader_position": lp or "", "copy_lag_sec": lag if lag is not None else "",
        "leader_close_utc": iso(lclose[lp]["t"]) if lp in lclose else "",
        "leader_lot_sol": lot.get(lp, ""),
        "leader_moves": oc.get("agg", {}).get(lp, {}).get("moves", ""),
        "leader_lp_sol_net": round(oc["agg"][lp]["sol"], 9) if lp in oc.get("agg", {}) else "",
        "leader_lp_token_net_ui": round(oc["agg"][lp]["tok"], 6) if lp in oc.get("agg", {}) else "",
        "leader_open_sig": lsig,
    })
    for k, x in r["txs"]:
        txrows.append([p, k, x["sig"], iso(x["t"]), 0, x["d"]["sol"] / 1e9, x["d"]["fee"] / 1e9, x["d"]["newRent"] / 1e9, x["d"]["closedBack"] / 1e9, x["d"]["tok"].get(m, "0") if m else "0"])
    for x in r["failed"]:
        txrows.append([p, "failed", x["sig"], iso(x["t"]), 1, x["d"]["sol"] / 1e9, x["d"]["fee"] / 1e9, 0, 0, "0"])
    for x in sl:
        txrows.append([p, "sale", x["sig"], iso(x["t"]), 0, x["d"]["sol"] / 1e9, x["d"]["fee"] / 1e9, x["d"]["newRent"] / 1e9, x["d"]["closedBack"] / 1e9, x["d"]["tok"].get(m, "0")])
for k, x in unlinked:
    txrows.append(["", k, x["sig"], iso(x["t"]), 1 if x["err"] else 0, x["d"]["sol"] / 1e9, x["d"]["fee"] / 1e9, x["d"]["newRent"] / 1e9, x["d"]["closedBack"] / 1e9, json.dumps(x["d"]["tok"])])

out = f"{S}/ans/pilot"
os.makedirs(out, exist_ok=True)
with open(f"{out}/pilot_positions.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader()
    for r in rows:
        w.writerow({k: (round(v, 9) if isinstance(v, float) else v) for k, v in r.items()})
with open(f"{out}/pilot_txs.csv", "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["position", "kind", "sig", "t_utc", "failed", "wallet_sol_delta", "tx_fee_sol", "rent_created_sol", "rent_returned_sol", "token_delta_raw"])
    w.writerows(txrows)
closed = [r for r in rows if r["status"] == "closed"]
print("positions", len(rows), "closed", len(closed), "matched", sum(1 for r in rows if r["leader_position"]),
      "net closed", round(sum(r["net_onchain_sol"] for r in closed), 4), "sales", sum(r["sales"] for r in rows),
      "unlinked", {k: sum(1 for kk, _ in unlinked if kk == k) for k in {kk for kk, _ in unlinked}})
print("unlinked other SOL", round(sum(x["d"]["sol"] for k, x in unlinked if k == "other") / 1e9, 4))
