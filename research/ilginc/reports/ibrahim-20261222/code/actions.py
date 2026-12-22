#!/usr/bin/env python3
"""İlginç's txs as readable actions: one row per (tx, position), or one per tx when no position is involved.

Sources (deduped by signature): data/raw/tx/<W> (archive), data/raw/live/tx/<W>, data/raw/live/backfill/<W>,
data/raw/fill/<W>. No network.

Row fields
  t, slot, sig, w (wallet), ok, err (custom program error code or text), fee_lamports
  kind     open | add | rebalance | reduce | remove | claim | close | swap | transfer | fail | other
           add = a rebalance that also puts fresh SOL in (net_sol > MIN_FLOW, i.e. beyond reinvested fees);
           reduce = a rebalance that takes SOL principal out (sol_out - sol_in > MIN_FLOW); token-side flows are
           recorded but not used for the label
  pool, name (SYMX-SYMY when known), mint (the non-SOL token), position, active (active bin after)
  bins     [min, max] after the action;  old [min, max] before (rebalance)
  sol_in / sol_out / sol_fee   SOL side moved into the LP / out of it / fees claimed (SOL)
  tok_in / tok_out / tok_fee   token side, in token units
  net_sol  sol_in - sol_out - sol_fee: > 0 = fresh SOL put into the position
  wallet_sol  change of the wallet's SOL + wSOL in this tx (fees included), in SOL
  wallet_tok  {mint: change} of other tokens owned by the wallet
  swap     {"mint", "tok", "sol", "via"} for token<->SOL swaps (Jupiter or a direct DLMM swap)
  tried    instruction names of a failed tx
Output: data/derived/actions/<W>/YYYY-MM-DD.jsonl (UTC days). Rebuilds days whose source files changed
(or all with --all). Wallets: data/raw/live/_state/wallets.txt unless given.
Usage: python3 scripts/actions.py [WALLET ...] [--all]
"""
import argparse
import glob
import json
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
import dlmm  # noqa: E402
from common import DERIVED, RAW  # noqa: E402

WSOL = "So11111111111111111111111111111111111111112"
JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"
OUT = os.path.join(DERIVED, "actions")
MIN_FLOW = 0.01        # SOL; smaller net moves inside a rebalance count as plain rebalance
MIN_TRANSFER = 0.001   # SOL; plain transfers below this are dust / rent noise
LAMPORTS = 1e9


def day(t):
    return datetime.fromtimestamp(t or 0, timezone.utc).strftime("%Y-%m-%d")


def sources(w):
    out = defaultdict(list)  # day -> files
    for pat in (os.path.join(RAW, "tx", w, "*.jsonl"), os.path.join(RAW, "live", "tx", w, "*.jsonl"),
                os.path.join(RAW, "live", "backfill", w, "*.jsonl"), os.path.join(RAW, "fill", w, "*.jsonl")):
        for p in glob.glob(pat):
            out[os.path.basename(p)[:10]].append(p)
    return out


def load_day(files):
    seen = {}
    for p in files:
        for line in open(p):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("tx") and r["signature"] not in seen:
                seen[r["signature"]] = r
    return sorted(seen.values(), key=lambda r: (r["tx"]["slot"], r.get("blockTime") or 0))


def ordered_ixs(tx):
    inner = {i["index"]: i["instructions"] for i in (tx["meta"].get("innerInstructions") or [])}
    for k, ix in enumerate(tx["transaction"]["message"]["instructions"]):
        yield ix
        for x in inner.get(k, []):
            yield x


class Tokens:
    """Mint decimals and symbols seen so far (decimals from tx token balances)."""

    def __init__(self):
        self.dec = {WSOL: 9}
        path = os.path.join(OUT, "_tokens.json")
        self.sym = json.load(open(path)) if os.path.exists(path) else {}

    def learn(self, meta):
        for b in (meta.get("preTokenBalances") or []) + (meta.get("postTokenBalances") or []):
            self.dec[b["mint"]] = b["uiTokenAmount"]["decimals"]

    def ui(self, mint, raw):
        return raw / 10 ** self.dec.get(mint, 0) if mint in self.dec else raw


def owner_deltas(meta, w):
    pre, post = defaultdict(int), defaultdict(int)
    for b in meta.get("preTokenBalances") or []:
        if b.get("owner") == w:
            pre[b["mint"]] += int(b["uiTokenAmount"]["amount"])
    for b in meta.get("postTokenBalances") or []:
        if b.get("owner") == w:
            post[b["mint"]] += int(b["uiTokenAmount"]["amount"])
    return {m: post[m] - pre[m] for m in set(pre) | set(post) if post[m] != pre[m]}


def err_code(err):
    if not err:
        return None
    try:
        return err["InstructionError"][1]["Custom"]
    except (TypeError, KeyError, IndexError):
        return json.dumps(err)[:80]


def tx_actions(r, w, toks, pools):
    tx, meta = r["tx"], r["tx"]["meta"]
    ok = meta.get("err") is None
    keys = [k["pubkey"] if isinstance(k, dict) else k for k in tx["transaction"]["message"]["accountKeys"]]
    wi = keys.index(w) if w in keys else None
    toks.learn(meta)
    deltas = owner_deltas(meta, w)
    wsol = deltas.pop(WSOL, 0)
    wallet_sol = ((meta["postBalances"][wi] - meta["preBalances"][wi]) if wi is not None else 0) + wsol
    base = {"t": r.get("blockTime"), "slot": tx["slot"], "sig": r["signature"], "w": w, "ok": ok,
            "err": err_code(meta.get("err")), "fee_lamports": meta.get("fee", 0),
            "wallet_sol": round(wallet_sol / LAMPORTS, 9),
            "wallet_tok": {m: toks.ui(m, d) for m, d in deltas.items()}}
    per_pos = defaultdict(lambda: {"ev": []})
    tried, jup, own_swaps, transfers = [], False, [], 0
    for ix in ordered_ixs(tx):
        if ix.get("programId") == JUPITER:
            jup = True
        p = ix.get("parsed")
        if ix.get("program") == "system" and isinstance(p, dict) and p.get("type") == "transfer":
            info = p["info"]
            if w in (info.get("source"), info.get("destination")) and info.get("lamports", 0) >= MIN_TRANSFER * LAMPORTS:
                transfers += 1
        d = dlmm.decode_ix(ix)
        if d:
            name, _, acc = d
            tried.append(name)
            if acc.get("lb_pair") and acc.get("token_x_mint"):
                pools.setdefault(acc["lb_pair"], {"x": acc["token_x_mint"], "y": acc["token_y_mint"]})
            if acc.get("position"):
                per_pos[acc["position"]].setdefault("pool", acc.get("lb_pair"))
            continue
        e = dlmm.decode_event(ix)
        if not e or not isinstance(e[1], dict):
            continue
        name, f = e
        if name == "Swap" and f.get("from") == w:
            own_swaps.append(f)
        elif f.get("position"):
            P = per_pos[f["position"]]
            P["ev"].append((name, f))
            if f.get("lb_pair"):
                P["pool"] = f["lb_pair"]

    rows = []
    if not ok:
        pos = next(iter(per_pos), None)
        pool = per_pos[pos].get("pool") if pos else None
        rows.append(dict(base, kind="fail", position=pos, pool=pool, tried=sorted(set(tried))))
        return rows

    for pos, P in per_pos.items():
        pool = P.get("pool")
        pm = pools.get(pool, {})
        side = "x" if pm.get("x") == WSOL else "y" if pm.get("y") == WSOL else None
        mint = pm.get("y") if side == "x" else pm.get("x") if side == "y" else None
        amt = defaultdict(int)  # add_x, add_y, rm_x, rm_y, fee_x, fee_y
        names, row = set(), dict(base, position=pos, pool=pool, mint=mint)
        for name, f in P["ev"]:
            names.add(name)
            if name == "AddLiquidity":
                amt["add_x"] += f["amounts"][0]
                amt["add_y"] += f["amounts"][1]
                row["active"] = f.get("active_bin_id")
            elif name == "RemoveLiquidity":
                amt["rm_x"] += f["amounts"][0]
                amt["rm_y"] += f["amounts"][1]
                row["active"] = f.get("active_bin_id")
            elif name in ("ClaimFee2", "ClaimFee"):
                if name == "ClaimFee2" or "ClaimFee2" not in {n for n, _ in P["ev"]}:
                    amt["fee_x"] += f.get("fee_x", 0)
                    amt["fee_y"] += f.get("fee_y", 0)
            elif name == "Rebalancing":
                amt["add_x"] += f["x_added_amount"]
                amt["add_y"] += f["y_added_amount"]
                amt["rm_x"] += f["x_withdrawn_amount"]
                amt["rm_y"] += f["y_withdrawn_amount"]
                amt["fee_x"] += f["x_fee_amount"]
                amt["fee_y"] += f["y_fee_amount"]
                row["active"] = f["active_bin_id"]
                row["old"] = [f["old_min_id"], f["old_max_id"]]
                row["bins"] = [f["new_min_id"], f["new_max_id"]]
        for ix in ordered_ixs(tx):  # opening range from the add instruction
            d = dlmm.decode_ix(ix)
            if d and d[0].startswith("add_liquidity_by_strategy") and d[2].get("position") == pos:
                sp = d[1].get("liquidity_parameter", {}).get("strategy_parameters", {})
                if "min_bin_id" in sp:
                    row["bins"] = [sp["min_bin_id"], sp["max_bin_id"]]
                    row["strategy"] = sp.get("strategy_type")
        if side:
            o = "y" if side == "x" else "x"
            row["sol_in"] = round(amt["add_" + side] / LAMPORTS, 9)
            row["sol_out"] = round(amt["rm_" + side] / LAMPORTS, 9)
            row["sol_fee"] = round(amt["fee_" + side] / LAMPORTS, 9)
            row["tok_in"] = toks.ui(mint, amt["add_" + o])
            row["tok_out"] = toks.ui(mint, amt["rm_" + o])
            row["tok_fee"] = toks.ui(mint, amt["fee_" + o])
            row["net_sol"] = round(row["sol_in"] - row["sol_out"] - row["sol_fee"], 9)
        else:
            row["raw"] = dict(amt)
        net = row.get("net_sol", 0)
        if "PositionCreate" in names:
            kind = "open"
        elif "PositionClose" in names:
            kind = "close"
        elif "Rebalancing" in names:
            principal = row.get("sol_in", 0) - row.get("sol_out", 0)
            kind = "add" if net > MIN_FLOW else "reduce" if principal < -MIN_FLOW else "rebalance"
        elif "AddLiquidity" in names:
            kind = "add"
        elif "RemoveLiquidity" in names:
            kind = "remove"
        elif names & {"ClaimFee", "ClaimFee2"}:
            kind = "claim"
        else:
            kind = "other"
        row["kind"] = kind
        rows.append(row)

    if not per_pos:
        toks_moved = {m: v for m, v in base["wallet_tok"].items() if v}
        if (jup or own_swaps) and toks_moved:
            mint = max(toks_moved, key=lambda m: abs(toks_moved[m]))
            via = "jupiter" if jup else "dlmm"
            pool = own_swaps[0]["lb_pair"] if own_swaps and not jup else None
            rows.append(dict(base, kind="swap", pool=pool, mint=mint,
                             swap={"mint": mint, "tok": toks_moved[mint], "sol": base["wallet_sol"], "via": via}))
        elif transfers:
            rows.append(dict(base, kind="transfer"))
        else:
            rows.append(dict(base, kind="other", tried=sorted(set(tried))))
    for row in rows:
        pm = pools.get(row.get("pool"), {})
        if pm:
            row["name"] = "%s-%s" % (toks.sym.get(pm["x"], pm["x"][:4]), toks.sym.get(pm["y"], pm["y"][:4]))
    return rows


def load_symbols():
    """Token symbols from the live market recorder (pool names 'AAA-SOL') into data/derived/actions/_tokens.json."""
    path = os.path.join(OUT, "_tokens.json")
    sym = json.load(open(path)) if os.path.exists(path) else {}
    import gzip
    import zlib
    for p in sorted(glob.glob(os.path.join(RAW, "live", "market", "*.jsonl.gz")))[-2:] + \
            sorted(glob.glob(os.path.join(RAW, "live", "market", "*.jsonl.gz")))[:1]:
        try:
            with gzip.open(p, "rt") as f:
                for line in f:
                    if '"type": "pool"' not in line[:40] and '"type":"pool"' not in line[:40]:
                        continue
                    d = json.loads(line).get("data") or {}
                    for k in ("token_x", "token_y"):
                        tk = d.get(k) or {}
                        if tk.get("address") and tk.get("symbol"):
                            sym[tk["address"]] = tk["symbol"]
        except (EOFError, OSError, zlib.error, ValueError):
            pass
    for p in glob.glob(os.path.join(RAW, "meteora_pools", "*.json")):
        try:
            d = json.load(open(p))
        except ValueError:
            continue
        d = d.get("data", d) if isinstance(d, dict) else {}
        for k in ("token_x", "token_y"):
            tk = d.get(k) or {}
            if isinstance(tk, dict) and tk.get("address") and tk.get("symbol"):
                sym.setdefault(tk["address"], tk["symbol"])
    sym[WSOL] = "SOL"
    os.makedirs(OUT, exist_ok=True)
    with open(path, "w") as f:
        json.dump(sym, f)
    return sym


def build(w, rebuild_all=False):
    src = sources(w)
    out_dir = os.path.join(OUT, w)
    os.makedirs(out_dir, exist_ok=True)
    pools_path = os.path.join(OUT, "_pools.json")
    pools = json.load(open(pools_path)) if os.path.exists(pools_path) else {}
    toks = Tokens()
    n_days = n_rows = 0
    for d in sorted(src):
        out = os.path.join(out_dir, d + ".jsonl")
        if not rebuild_all and os.path.exists(out) and \
                os.path.getmtime(out) >= max(os.path.getmtime(p) for p in src[d]):
            continue
        rows = []
        for r in load_day(src[d]):
            rows += tx_actions(r, w, toks, pools)
        tmp = out + ".tmp"
        with open(tmp, "w") as f:
            for row in rows:
                f.write(json.dumps(row, separators=(",", ":")) + "\n")
        os.replace(tmp, out)
        n_days += 1
        n_rows += len(rows)
    with open(pools_path + ".tmp", "w") as f:
        json.dump(pools, f)
    os.replace(pools_path + ".tmp", pools_path)
    return n_days, n_rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wallets", nargs="*")
    ap.add_argument("--all", action="store_true")
    a = ap.parse_args()
    ws = a.wallets or [l.split("#")[0].strip() for l in open(os.path.join(RAW, "live", "_state", "wallets.txt"))
                       if l.split("#")[0].strip()]
    load_symbols()
    for w in ws:
        n_days, n_rows = build(w, a.all)
        print("%s: %d days rebuilt, %d rows" % (w[:4], n_days, n_rows), flush=True)


if __name__ == "__main__":
    main()
