#!/usr/bin/env bash
# Lot-scaling study for one or more leader wallets: chain -> actions -> episodes -> top-ups -> scale triggers.
# Usage: research/ilginc/ibrahim/scale_run.sh SINCE_ISO WALLET [WALLET ...]
# Needs HELIUS_API_KEY in the environment or research/ilginc/ibrahim/.env (never printed). Output: data/out/
set -euo pipefail
cd "$(dirname "$0")"
SINCE=$1; shift
mkdir -p data/out
for W in "$@"; do
  echo "== $W"
  python3 -I code/fetch_raw.py "$W" --since "$SINCE" ${LIMIT:+--limit $LIMIT}
  python3 -I code/actions.py "$W"
  python3 -I code/episodes.py "$W"
  cat data/derived/actions/"$W"/*.jsonl | gzip > data/out/actions_"${W:0:4}".jsonl.gz
  cp data/derived/episodes/"$W".csv data/out/episodes_"${W:0:4}".csv
  (cd data/out && python3 -I ../../../topups.py actions_"${W:0:4}".jsonl.gz episodes_"${W:0:4}".csv > topups_"${W:0:4}".txt)
  python3 -I ../scale_trigger.py data/out/actions_"${W:0:4}".jsonl.gz data/out/episodes_"${W:0:4}".csv data/out/topup_moves_"${W:0:4}".csv \
     > data/out/scale_"${W:0:4}".txt || echo "scale_trigger failed for ${W:0:4} (too few episodes?)"
  tail -n 40 data/out/scale_"${W:0:4}".txt || true
done
