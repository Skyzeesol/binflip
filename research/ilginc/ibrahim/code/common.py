"""Shared helpers: paths, .env loading, JSON-RPC calls with retry/backoff."""
import json
import os
import threading
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "data", "raw")
DERIVED = os.path.join(ROOT, "data", "derived")

PUBLICNODE = "https://solana-rpc.publicnode.com"  # fast, but keeps only ~1.5 days of history
MAINNET = "https://api.mainnet-beta.solana.com"   # full history, heavily rate-limited
METEORA_OPEN = "https://dlmm.datapi.meteora.ag/portfolio/open?user={}"


def load_env():
    path = os.path.join(ROOT, ".env")
    if not os.path.exists(path):
        return
    for line in open(path):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())


def helius_url():
    key = os.environ.get("HELIUS_API_KEY")
    return "https://mainnet.helius-rpc.com/?api-key=" + key if key else None


def archive_url():
    """Best endpoint that has full history."""
    return helius_url() or MAINNET


class QuotaError(RuntimeError):
    """Provider refuses for plan/credit reasons: stop everything, don't retry."""


_lock = threading.Lock()
_next_slot = [0.0]


def _throttle(url):
    """Global client-side rate limit for Helius (free plan ~10 req/s)."""
    if "helius" not in url:
        return
    gap = 1.0 / float(os.environ.get("HELIUS_RPS", "9"))
    with _lock:
        now = time.time()
        wait = _next_slot[0] - now
        _next_slot[0] = max(now, _next_slot[0]) + gap
    if wait > 0:
        time.sleep(wait)


def _is_rate_limit(code, msg):
    return code == 429 or "too many" in msg.lower() or "rate limit" in msg.lower()


def rpc(url, method, params, retries=8, timeout=40):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    last = None
    for attempt in range(retries):
        _throttle(url)
        try:
            req = urllib.request.Request(url, data=body, headers={
                "content-type": "application/json", "user-agent": "lp-research/0.1"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                d = json.load(r)
        except urllib.error.HTTPError as e:
            last = "HTTP %s" % e.code
            if e.code in (401, 402, 403):
                raise QuotaError("HTTP %s from %s: plan limit, credits exhausted or bad key"
                                 % (e.code, "Helius" if "helius" in url else "RPC"))
            if e.code == 429 or e.code >= 500:
                time.sleep(min(60, 2 ** attempt))
                continue
            raise
        except (urllib.error.URLError, OSError, ValueError) as e:
            last = repr(e)
            time.sleep(min(60, 2 ** attempt))
            continue
        err = d.get("error")
        if err:
            msg, code = str(err.get("message", "")), err.get("code")
            last = msg
            if "credit" in msg.lower() or "upgrade" in msg.lower() or "plan" in msg.lower():
                raise QuotaError("%s: %s" % (method, msg))
            if _is_rate_limit(code, msg):
                time.sleep(min(60, 2 ** attempt))
                continue
            raise RuntimeError("%s: %s" % (method, err))
        return d.get("result")
    raise RuntimeError("%s: retries exhausted (%s)" % (method, last))


def get_json(url, timeout=30):
    req = urllib.request.Request(url, headers={"user-agent": "lp-research/0.1"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def get_tx(url, sig):
    return rpc(url, "getTransaction",
               [sig, {"maxSupportedTransactionVersion": 1, "encoding": "jsonParsed"}])


def read_jsonl(path):
    """Read a JSONL file, tolerating a truncated last line."""
    out = []
    if not os.path.exists(path):
        return out
    for line in open(path):
        try:
            out.append(json.loads(line))
        except ValueError:
            pass
    return out


def sig_path(wallet):
    return os.path.join(RAW, "signatures", wallet + ".jsonl")
