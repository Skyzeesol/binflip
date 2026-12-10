"""Scout's ranking vs simple rankers on İlginç's real pool choices (Ibrahim's pick_samples table).

pick_samples_<wallet>.csv.gz: one row per candidate SOL pool per new-token entry of the wallet
(`ev` = entry, `y` = 1 for the pool it picked), features from the market snapshot <= 7 min before.
lg_* columns are log10(1 + x); f1 = 1h fees USD; ft1 = 1h fee/TVL %; seen = token traded before by
the family; since_exit_h = hours since the family last left the token.

For each ranker, per entry: the chosen pool's rank among the candidates -> AUC (share of other
candidates ranked below it), top-1 / top-3 / top-10 hit rate. Split new vs repeat tokens and by half.
Scout v0/v1 score = mean percentile of 30-min fee/TVL and volume; the table has 1h volume only, so
1h volume stands in for 30-min volume (eligibility rules are not applied: same candidate set for all).

  python3 -I pick_scout.py <pick_samples_*.csv.gz> [more files...]
"""
import csv, gzip, math, sys
from collections import defaultdict


def lg(v):
    return 10 ** float(v) - 1 if v not in ("", None) else None


def load(path):
    evs = defaultdict(list)
    with gzip.open(path, "rt") as f:
        for r in csv.DictReader(f):
            evs[(r["ev"])].append(r)
    return evs


def pct_rank(vals):
    """percentile of each value among the list (ties low), like scout.ts pct()"""
    n = len(vals)
    out = []
    for v in vals:
        if v is None:
            out.append(None)
            continue
        below = sum(1 for x in vals if x is not None and x < v)
        out.append(below / (n - 1) if n > 1 else 1.0)
    return out


def rankers(rows):
    f30 = [lg(r["lg_f30"]) for r in rows]
    tvl = [float(r["tvl"]) if r["tvl"] else None for r in rows]
    v1 = [lg(r["lg_v1"]) for r in rows]
    ftr30 = [(a / b * 100) if (a is not None and b) else None for a, b in zip(f30, tvl)]
    p_ftr, p_v = pct_rank(ftr30), pct_rank(v1)
    scout = [(a + b) / 2 if (a is not None and b is not None) else None for a, b in zip(p_ftr, p_v)]
    p_f30 = pct_rank(f30)
    since = [float(r["since_exit_h"]) if r["since_exit_h"] else None for r in rows]
    return {
        "scout v0/v1 (fee/TVL30 + vol)": scout,
        "fee/TVL 30m": ftr30,
        "fees 30m (abs)": f30,
        "fees 1h (abs)": [float(r["f1"]) if r["f1"] else None for r in rows],
        "volume 1h": v1,
        "fees30 + fee/TVL30": [(a + b) / 2 if (a is not None and b is not None) else None for a, b in zip(p_f30, p_ftr)],
        "recency (repeat)": [(-s if s is not None else None) for s in since],
    }


def score(evs, filt=lambda rows, chosen: True):
    res = defaultdict(lambda: {"n": 0, "auc": 0.0, "t1": 0, "t3": 0, "t10": 0, "cands": 0})
    for ev, rows in evs.items():
        ch = [i for i, r in enumerate(rows) if r["y"] == "1"]
        if len(ch) != 1 or len(rows) < 2:
            continue
        c = ch[0]
        if not filt(rows, rows[c]):
            continue
        for name, vals in rankers(rows).items():
            if vals[c] is None:
                continue
            others = [v for i, v in enumerate(vals) if i != c]
            others = [-math.inf if v is None else v for v in others]
            below = sum(1 for v in others if v < vals[c]) + 0.5 * sum(1 for v in others if v == vals[c])
            rank = 1 + sum(1 for v in others if v > vals[c])
            s = res[name]
            s["n"] += 1
            s["auc"] += below / len(others)
            s["t1"] += rank <= 1
            s["t3"] += rank <= 3
            s["t10"] += rank <= 10
            s["cands"] += len(rows)
    return res


def show(title, res):
    print(f"\n{title}")
    print(f"  {'ranker':32} {'n':>4} {'AUC':>6} {'top1':>6} {'top3':>6} {'top10':>6} {'cands':>6}")
    for name, s in res.items():
        if not s["n"]:
            continue
        n = s["n"]
        print(f"  {name:32} {n:4d} {s['auc']/n:6.3f} {s['t1']/n:6.1%} {s['t3']/n:6.1%} {s['t10']/n:6.1%} {s['cands']/n:6.0f}")


for path in sys.argv[1:]:
    evs = load(path)
    times = sorted({int(rows[0]["t"]) for rows in evs.values()})
    mid = times[len(times) // 2]
    print(f"\n==== {path.split('/')[-1]}: {len(evs)} entries")
    show("all entries", score(evs))
    show("new tokens (never traded by the family)", score(evs, lambda rows, c: c["seen"] == "0"))
    show("repeat tokens", score(evs, lambda rows, c: c["seen"] != "0"))
    show("new tokens, 2nd half", score(evs, lambda rows, c: c["seen"] == "0" and int(c["t"]) >= mid))
