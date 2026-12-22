"""Top-ups vs real scale-ups in İlginç's SOL-side moves (answer to Ibrahim's request 6).

Input: Ibrahim's per-tx action log (actions_<wallet>.jsonl.gz: kind, position, mint, sol_in/sol_out
= SOL put into / taken out of the LP by that tx, tok_*), and his episodes CSV (one row per stretch
in a token, cash pnl_sol from wallet balances, first_sol, max_sol).

1. Every SOL-side rebalance (no token in or out) of a position, against the position's lot (its
   first deposit), is one of:
     same       re-added what was withdrawn (±0.5 % of lot)
     refill     withdrew less than the lot and re-added exactly the lot: a top-up after a loss
     skim       withdrew more than the lot and re-added exactly the lot: profit taken out
     scale_up   re-added more than both the withdrawn amount and the lot: fresh SOL above the lot
     other
   plus `add` txs (fresh SOL outside a move).
2. Per episode: the rise of peak net capital (Ibrahim's max_sol − first_sol: fresh SOL that left the
   wallet into the token) split into the part refills explain and the rest ("above the lot"), then
   the episode result by group. `add` txs are NOT counted as fresh: most re-deposit SOL that an
   earlier remove/close of the same token released (41,657 SOL of adds on BviQ), and the peak-capital
   figure already counts only fresh SOL. Ibrahim's 2w: "profit is in the scaled episodes" used the
   peak, which also rises on refills; this separates them.

  python3 -I topups.py <actions.jsonl.gz> <episodes.csv> [tolerance=0.005]
Writes topup_moves.csv (one row per SOL-side move) next to the actions file's name in the cwd.
"""
import csv, gzip, json, sys
from collections import defaultdict

acts_path, eps_path = sys.argv[1], sys.argv[2]
TOL = float(sys.argv[3]) if len(sys.argv) > 3 else 0.005

lot, mint_of = {}, {}
moves = []
adds = defaultdict(float)  # (mint) -> list of (t, sol)
add_rows = []
with gzip.open(acts_path, "rt") as f:
    for line in f:
        o = json.loads(line)
        if not o.get("ok"):
            continue
        k, pos = o["kind"], o.get("position")
        if not pos:
            continue
        if o.get("mint"):
            mint_of[pos] = o["mint"]
        sin, sout = o.get("sol_in") or 0.0, o.get("sol_out") or 0.0
        if k == "open" and sin > 0:
            lot.setdefault(pos, sin)
        elif k == "add" and sin > 0:
            if pos not in lot:
                lot[pos] = sin  # a funding of an empty open
            else:
                add_rows.append((o["t"], mint_of.get(pos), pos, sin))
        elif k == "rebalance" and (o.get("tok_in") or 0) == 0 and (o.get("tok_out") or 0) == 0 and sout > 0:
            L = lot.get(pos)
            if not L:
                continue
            e = TOL * L
            if abs(sin - sout) <= e:
                c = "same"
            elif sout < L - e and abs(sin - L) <= e:
                c = "refill"
            elif sout > L + e and abs(sin - L) <= e:
                c = "skim"
            elif sin > max(sout, L) + e:
                c = "scale_up"
            else:
                c = "other"
            moves.append(dict(t=o["t"], sig=o["sig"], position=pos, mint=mint_of.get(pos, ""), pool=o.get("pool", ""), lot=L, sol_out=sout, sol_in=sin, cls=c,
                              fresh_above_lot=max(0.0, sin - max(sout, L)) if c == "scale_up" else 0.0,
                              refill_sol=(sin - sout) if c == "refill" else 0.0))

out = "topup_moves_" + acts_path.split("actions_")[-1].split(".")[0] + ".csv"
with open(out, "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=list(moves[0].keys()))
    w.writeheader()
    w.writerows(moves)

n = len(moves)
by = defaultdict(int)
for m in moves:
    by[m["cls"]] += 1
diff = [m for m in moves if m["cls"] != "same"]
print(f"SOL-side moves: {n}  (wrote {out})")
for c in ["same", "refill", "skim", "scale_up", "other"]:
    print(f"  {c:9} {by[c]:6d}  {by[c]/n:6.1%}   of moves where withdrawn != re-added: {by[c]/max(1,len(diff)):6.1%}" if c != "same" else f"  {c:9} {by[c]:6d}  {by[c]/n:6.1%}")
print(f"  fresh SOL above the lot in moves: {sum(m['fresh_above_lot'] for m in moves):.2f} SOL; refills: {sum(m['refill_sol'] for m in moves):.2f} SOL; adds (outside moves): {sum(a[3] for a in add_rows):.2f} SOL in {len(add_rows)} txs")

# ---- per episode
eps = []
with open(eps_path) as f:
    for r in csv.DictReader(f):
        if r["status"] != "closed":
            continue
        import datetime as dt
        ts = lambda s: dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc).timestamp()
        eps.append(dict(mint=r["mint"], name=r["name"], start=ts(r["start"]), end=ts(r["end"]), first=float(r["first_sol"]), peak=float(r["max_sol"]), pnl=float(r["pnl_sol"])))
bym = defaultdict(list)
for e in eps:
    bym[e["mint"]].append(e)
def ep_of(mint, t):
    for e in bym.get(mint, []):
        if e["start"] - 5 <= t <= e["end"] + 5:
            return e
    return None
for e in eps:
    e["above"] = 0.0
    e["refill"] = 0.0
for m in moves:
    e = ep_of(m["mint"], m["t"])
    if e:
        e["above"] += m["fresh_above_lot"]
        e["refill"] += m["refill_sol"]
for e in eps:
    # peak capital rise not explained by refills = real scale-up (fresh SOL beyond the lot)
    e["above"] = max(0.0, e["peak"] - e["first"] - e["refill"])

def grp(title, sel):
    g = [e for e in eps if sel(e)]
    if not g:
        return
    pnl = sum(e["pnl"] for e in g)
    first = sum(e["first"] for e in g)
    win = sum(1 for e in g if e["pnl"] > 0) / len(g)
    print(f"  {title:52} {len(g):5d} ep  pnl {pnl:+8.2f} SOL  per first lot {pnl/first:+7.1%}  win {win:5.1%}")

span = (min(e["start"] for e in eps), max(e["end"] for e in eps))
print(f"\nClosed episodes in the archive span: {len(eps)}")
print(" by Ibrahim's peak-capital rule (2w):")
grp("peak >= 2x first lot", lambda e: e["peak"] >= 2 * e["first"])
grp("peak 1.2-2x", lambda e: 1.2 * e["first"] <= e["peak"] < 2 * e["first"])
grp("peak < 1.2x", lambda e: e["peak"] < 1.2 * e["first"])
print(" by peak-capital rise minus refills (real scale-up):")
grp("above-lot >= 1x first lot (real scale-up)", lambda e: e["above"] >= e["first"])
grp("above-lot 0.2-1x", lambda e: 0.2 * e["first"] <= e["above"] < e["first"])
grp("above-lot < 0.2x", lambda e: e["above"] < 0.2 * e["first"])
print(" the cases 2w counts as scaled but are mostly refills:")
grp("peak >= 2x but above-lot < 1x (refills made it 'scaled')", lambda e: e["peak"] >= 2 * e["first"] and e["above"] < e["first"])
grp("peak >= 2x and above-lot >= 1x", lambda e: e["peak"] >= 2 * e["first"] and e["above"] >= e["first"])
tot_rise = sum(max(0.0, e["peak"] - e["first"]) for e in eps)
print(f"  peak-capital rise over all episodes {tot_rise:.2f} SOL, of which refills {sum(min(e['refill'], max(0.0, e['peak'] - e['first'])) for e in eps):.2f} SOL")
