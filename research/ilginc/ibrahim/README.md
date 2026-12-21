# Ibrahim's action / episode tools (vendored) + lot-scaling runner

`code/actions.py`, `episodes.py`, `dlmm.py`, `common.py` and `ref/dlmm_idl.json` come unchanged from Ibrahim's
package of 2026-12-07 (`skyspeed_20261207/code`). `code/fetch_raw.py` and `scale_run.sh` are ours.

    HELIUS_API_KEY=... research/ilginc/ibrahim/scale_run.sh 2026-12-14T00:00:00Z <wallet> [<wallet> ...]

Per wallet: raw txs -> `data/raw/tx/<W>/`, actions, episodes (cash PnL per token stretch), top-up classes
(`../topups.py`) and scale triggers (`../scale_trigger.py`). Everything lands in `data/out/` (gitignored).
`LIMIT=N` fetches only the newest N signatures (testing). The key is read from the environment or `./.env`
and never printed.
