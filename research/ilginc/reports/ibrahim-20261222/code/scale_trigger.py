"""When and on what signal İlginç (BviQ) raises his lot; how certain "fixed lot ~ 0%" is.

Scaled episode = peak capital minus refills >= 2 first lots (as in topups.py); timed by the first act
where net SOL committed (sol_in - sol_out, minus refills) reaches 2 lots. Signals before the scale are
compared with unscaled episodes at the same age. Bootstrap CIs over episodes.

  python3 -I scale_trigger.py <actions.jsonl.gz> <episodes.csv> <topup_moves.csv>
"""
import gzip, json, csv, sys, statistics as st, datetime as dt
from collections import defaultdict
acts_p, eps_p, moves_p = sys.argv[1:4]
ts = lambda s: dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S").replace(tzinfo=dt.timezone.utc).timestamp()
eps = [dict(mint=r["mint"], name=r["name"], start=ts(r["start"]), end=ts(r["end"]), first=float(r["first_sol"]),
            peak=float(r["max_sol"]), pnl=float(r["pnl_sol"]), fees=float(r["fees_sol"])) for r in csv.DictReader(open(eps_p)) if r["status"] == "closed" and float(r["first_sol"]) > 0]
mv = {r["sig"]: r for r in csv.DictReader(open(moves_p))}
bym = defaultdict(list)
for e in eps: bym[e["mint"]].append(e); e["acts"] = []
for l in gzip.open(acts_p, "rt"):
    r = json.loads(l)
    if not r.get("ok") or r["kind"] not in ("open", "add", "rebalance", "reduce", "close"): continue
    for e in bym.get(r.get("mint"), []):
        if e["start"] - 5 <= r["t"] <= e["end"] + 5: e["acts"].append(r); break
for e in eps:
    e["acts"].sort(key=lambda r: (r["t"], r["slot"]))
    net = 0.0; refill = 0.0; e["t_scale"] = None; first_open = None
    for r in e["acts"]:
        if r["kind"] == "open" and first_open is None: first_open = r
        net += (r.get("sol_in") or 0) - (r.get("sol_out") or 0)
        if r["sig"] in mv: refill += float(mv[r["sig"]]["refill_sol"])
        if e["t_scale"] is None and net - refill >= 2 * e["first"]: e["t_scale"] = r["t"]; e["scale_act"] = r
    fresh = max(0.0, e["peak"] - e["first"] - refill)
    e["fresh"] = fresh; e["open"] = first_open
    e["bs"] = None
    if first_open and first_open.get("bins"):
        w = first_open["bins"][1] - first_open["bins"][0] + 1; e["bs"] = 100 / w
def window(e, t0, t1):
    a = [r for r in e["acts"] if t0 <= r["t"] < t1]
    fee = sum(r.get("sol_fee") or 0 for r in a)
    moves = sum(1 for r in a if r["kind"] == "rebalance")
    act0 = e["open"].get("active") if e["open"] else None
    last = [r for r in e["acts"] if r["t"] < t1 and r.get("active") is not None]
    dbin = (last[-1]["active"] - act0) if (last and act0 is not None) else 0
    px = ((1 + e["bs"] / 1e4) ** dbin - 1) if e["bs"] else 0
    return fee / e["first"], moves, px
sc = [e for e in eps if e["t_scale"] and e["open"] and e["fresh"] >= e["first"]]
un = [e for e in eps if not e["t_scale"] and e["open"] and e["fresh"] < 0.2 * e["first"]]
print(f"episodes {len(eps)}  scaled(peak-refill >= 2 lots, timed) {len(sc)}  unscaled(<0.2 lot) {len(un)}")
ages = sorted((e["t_scale"] - e["start"]) / 60 for e in sc)
q = lambda xs, p: xs[min(len(xs) - 1, int(p * len(xs)))]
print("age at first full extra lot (min): p10 %.1f p25 %.1f med %.1f p75 %.1f p90 %.1f" % tuple(q(ages, p) for p in (.1, .25, .5, .75, .9)))
kinds = defaultdict(int)
for e in sc: kinds[e["scale_act"]["kind"]] += 1
print("how the lot was raised (first act that crossed 1 lot):", dict(kinds))
print("hold min  scaled med %.0f  unscaled med %.0f" % (st.median((e["end"] - e["start"]) / 60 for e in sc), st.median((e["end"] - e["start"]) / 60 for e in un)))
# matched: for each scaled ep, at its age a, compare with unscaled eps alive >= a measured over [start, start+a]
rows = []
for e in sc:
    a = e["t_scale"] - e["start"]
    s_fee, s_mv, s_px = window(e, e["start"], e["t_scale"])
    ctl = [window(c, c["start"], c["start"] + a) for c in un if c["end"] - c["start"] >= a]
    if len(ctl) < 20: continue
    pct = lambda v, xs: sum(1 for x in xs if x < v) / len(xs)
    rows.append((pct(s_fee, [c[0] for c in ctl]), pct(s_mv, [c[1] for c in ctl]), pct(s_px, [c[2] for c in ctl]), s_px, s_fee))
print(f"\nmatched at same age ({len(rows)} scaled eps): percentile of scaled ep among unscaled eps of the same age (0.5 = no difference)")
for i, n in enumerate(["SOL fee claimed / lot", "moves (rebalances)", "price change since open"]):
    v = sorted(r[i] for r in rows); print(f"  {n:28} median pct {st.median(v):.2f}  share above unscaled median {sum(1 for x in v if x > .5)/len(v):.0%}")
pxs = sorted(r[3] for r in rows)
print("  price change before scale: med %+.1f%%  share up %.0f%%  share >+10%% %.0f%%" % (100 * st.median(pxs), 100 * sum(1 for x in pxs if x > 0) / len(pxs), 100 * sum(1 for x in pxs if x > .1) / len(pxs)))
# pnl/lot by group
g = lambda xs: (sum(e["pnl"] for e in xs) / sum(e["first"] for e in xs), sum(1 for e in xs if e["pnl"] > 0) / len(xs), sum(e["pnl"] for e in xs))
print("\npnl per first lot / win / total SOL:  scaled %+.1f%% %.0f%% %+.1f | unscaled %+.1f%% %.0f%% %+.1f" % (100*g(sc)[0], 100*g(sc)[1], g(sc)[2], 100*g(un)[0], 100*g(un)[1], g(un)[2]))
# fee rate per SOL-minute before vs after scale in scaled eps (is added capital as productive?)
b = a_ = bt = at = 0
for e in sc:
    for r in e["acts"]:
        if r["kind"] != "rebalance": continue
        if r["t"] < e["t_scale"]: b += r.get("sol_fee") or 0
        else: a_ += r.get("sol_fee") or 0
    bt += (e["t_scale"] - e["start"]) / 60 * e["first"]; at += (e["end"] - e["t_scale"]) / 60 * (e["first"] + e["fresh"])
print("SOL fee per SOL-hour: before scale %.4f  after scale %.4f (after uses first+fresh as capital, an upper bound on capital)" % (60 * b / bt, 60 * a_ / at))
# bootstrap the fixed-lot return per lot across all closed eps (pnl scaled to first lot: pnl*first/peakcapital approx)
import random
random.seed(1)
fx = [(e["pnl"] * e["first"] / (e["first"] + e["fresh"]), e["first"]) for e in eps if e["open"]]
def r_(xs): return sum(p for p, _ in xs) / sum(f for _, f in xs)
bs = sorted(r_([random.choice(fx) for _ in fx]) for _ in range(2000))
print("\nfixed-lot estimate per lot (pnl × first/(first+fresh)): %+.2f%%  95%% CI [%+.2f%%, %+.2f%%]  n=%d" % (100 * r_(fx), 100 * bs[50], 100 * bs[1949], len(fx)))
fl = [(e["pnl"], e["first"] + e["fresh"]) for e in eps if e["open"]]
bs = sorted(r_([random.choice(fl) for _ in fl]) for _ in range(2000))
print("leader actual per SOL committed: %+.2f%%  95%% CI [%+.2f%%, %+.2f%%]" % (100 * r_(fl), 100 * bs[50], 100 * bs[1949]))

early = [e for e in sc if e["t_scale"] - e["start"] <= 120]
late = [e for e in sc if e["t_scale"] - e["start"] > 120]
print("\nscaled within 2 min of open (size chosen at entry): %d eps  pnl/first %+.1f%% win %.0f%% total %+.1f" % (len(early), 100*g(early)[0], 100*g(early)[1], g(early)[2]))
print("scaled later (pyramiding):                         %d eps  pnl/first %+.1f%% win %.0f%% total %+.1f" % (len(late), 100*g(late)[0], 100*g(late)[1], g(late)[2]))
for nm, grp_ in (("early", early), ("late", late)):
    pr = [r for e, r in zip([e for e in sc], [None]*len(sc))]
lr = []
for e in late:
    a = e["t_scale"] - e["start"]; s_fee, s_mv, s_px = window(e, e["start"], e["t_scale"])
    ctl = [window(c, c["start"], c["start"] + a) for c in un if c["end"] - c["start"] >= a]
    if len(ctl) < 20: continue
    pct = lambda v, xs: sum(1 for x in xs if x < v) / len(xs)
    lr.append((pct(s_fee, [c[0] for c in ctl]), pct(s_mv, [c[1] for c in ctl]), pct(s_px, [c[2] for c in ctl]), s_px))
print(f"late scalers matched at same age ({len(lr)}):")
for i, n in enumerate(["SOL fee claimed / lot", "moves (rebalances)", "price change since open"]):
    v = sorted(r[i] for r in lr); print(f"  {n:28} median pct {st.median(v):.2f}  share above unscaled median {sum(1 for x in v if x > .5)/len(v):.0%}")
v = sorted(r[3] for r in lr); print("  price change before scale: med %+.1f%%  share up %.0f%%" % (100*st.median(v), 100*sum(1 for x in v if x > 0)/len(v)))
# entry size vs open burst: how many positions opened within 2 min at start
import collections
nopen = collections.Counter()
for e in early:
    nopen[sum(1 for r in e["acts"] if r["kind"] == "open" and r["t"] - e["start"] <= 120)] += 1
print("early scalers: positions opened in first 2 min:", dict(sorted(nopen.items())))
print("\nIs the early signal predictive on its own? (episodes alive >= A min, split by SOL fee/lot in first A min)")
for A in (10, 30):
    alive = [e for e in eps if e["open"] and e["end"] - e["start"] >= A * 60]
    for nm, pool in (("all", alive), ("unscaled only", [e for e in alive if e in un])):
        xs = sorted(pool, key=lambda e: window(e, e["start"], e["start"] + A * 60)[0])
        k = len(xs) // 4
        top, rest = xs[-k:], xs[:-k]
        print(f"  A={A:2d} {nm:14} n={len(xs):4d}  top quartile pnl/first {100*g(top)[0]:+6.1f}% win {100*g(top)[1]:3.0f}% | rest {100*g(rest)[0]:+6.1f}% win {100*g(rest)[1]:3.0f}%  | top-quartile share later scaled {sum(1 for e in top if e in sc)/len(top):.0%}")
pn = sorted((e["pnl"] for e in sc), reverse=True)
print("\nscaled eps: total %+.1f SOL, top5 %+.1f, top10 %+.1f, top20 %+.1f; per SOL committed %+.1f%%" % (sum(pn), sum(pn[:5]), sum(pn[:10]), sum(pn[:20]), 100*sum(pn)/sum(e["first"]+e["fresh"] for e in sc)))
for e in sorted(sc, key=lambda e: -e["pnl"])[:8]:
    print("  %-14s first %.2f peak %.2f pnl %+.2f hold %.0fmin scale@%.0fmin" % (e["name"][:14], e["first"], e["peak"], e["pnl"], (e["end"]-e["start"])/60, (e["t_scale"]-e["start"])/60))
mths = defaultdict(lambda: [0, 0.0])
for e in sc:
    m = dt.datetime.fromtimestamp(e["start"], dt.timezone.utc).strftime("%Y-%m-%d")[:8] + ("1" if dt.datetime.fromtimestamp(e["start"], dt.timezone.utc).day <= 15 else "2")
    mths[m][0] += 1; mths[m][1] += e["pnl"]
print("by half-month:", {k: (v[0], round(v[1], 1)) for k, v in sorted(mths.items())})
