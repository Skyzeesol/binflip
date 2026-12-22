#!/usr/bin/env python3
"""Download a wallet's transactions into data/raw/tx/<W>/YYYY-MM-DD.jsonl, the format actions.py reads.

Rows: {signature, blockTime, err, tx} with tx = getTransaction(jsonParsed, maxSupportedTransactionVersion 1).
Signatures newest-first from --until (default now) back to --since, failed txs included. Resumable: signatures
already in the wallet's files are skipped. RPC: Helius when HELIUS_API_KEY is set (env or ../.env), else
api.mainnet-beta (slow). The key is never printed.
Usage: python3 code/fetch_raw.py WALLET --since 2026-12-14T00:00:00Z [--until ...] [--rps 8] [--limit N]
"""
import argparse
import glob
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(__file__))
from common import MAINNET, RAW, get_tx, helius_url, load_env, rpc  # noqa: E402


def ts(s):
    return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("wallet")
    ap.add_argument("--since", required=True)
    ap.add_argument("--until")
    ap.add_argument("--rps", type=float, default=8)
    ap.add_argument("--limit", type=int, default=0, help="stop after this many signatures (testing)")
    a = ap.parse_args()
    load_env()
    os.environ["HELIUS_RPS"] = str(a.rps)
    url = helius_url() or MAINNET
    print("rpc:", "helius" if "helius" in url else "mainnet-beta", flush=True)
    since, until = ts(a.since), ts(a.until) if a.until else None
    out_dir = os.path.join(RAW, "tx", a.wallet)
    os.makedirs(out_dir, exist_ok=True)
    have = set()
    for p in glob.glob(os.path.join(out_dir, "*.jsonl")):
        for line in open(p):
            try:
                have.add(json.loads(line)["signature"])
            except (ValueError, KeyError):
                pass
    sigs, before = [], None
    while True:
        opts = {"limit": 1000}
        if before:
            opts["before"] = before
        page = rpc(url, "getSignaturesForAddress", [a.wallet, opts]) or []
        if not page:
            break
        stop = False
        for s in page:
            t = s.get("blockTime") or 0
            if until and t > until:
                continue
            if t < since:
                stop = True
                break
            sigs.append(s)
        before = page[-1]["signature"]
        if stop or (a.limit and len(sigs) >= a.limit):
            break
    if a.limit:
        sigs = sigs[: a.limit]
    todo = [s for s in sigs if s["signature"] not in have]
    print("signatures %d, new %d" % (len(sigs), len(todo)), flush=True)
    files, done, t0 = {}, 0, time.time()

    def fetch(s):
        return s, get_tx(url, s["signature"])

    workers = 1 if "helius" not in url else max(1, int(a.rps))
    with ThreadPoolExecutor(workers) as ex:
        for s, tx in ex.map(fetch, todo):
            if tx is None:
                continue
            d = datetime.fromtimestamp(s.get("blockTime") or 0, timezone.utc).strftime("%Y-%m-%d")
            f = files.get(d) or open(os.path.join(out_dir, d + ".jsonl"), "a")
            files[d] = f
            f.write(json.dumps({"signature": s["signature"], "blockTime": s.get("blockTime"), "err": s.get("err"), "tx": tx},
                               separators=(",", ":")) + "\n")
            done += 1
            if done % 500 == 0:
                print("  %d/%d (%.0fs)" % (done, len(todo), time.time() - t0), flush=True)
    for f in files.values():
        f.close()
    print("written %d" % done, flush=True)


if __name__ == "__main__":
    main()
