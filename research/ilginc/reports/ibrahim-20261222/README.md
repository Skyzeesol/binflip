# SkySpeedBot → Ibrahim: one month on İlginç's engine (22 Dec 2026)

Everything here is public on-chain or public API data; no keys. Times UTC, amounts SOL unless marked.
"Leader" = İlginç's family A bot wallet of the day. Confidence tags: **certain** (no exceptions or ~100 %),
**strong** (large majority, mechanism understood), **weak** (a tendency that did not hold out of sample),
**open** (not explained).

## 0. Summary

| Question | Status |
|---|---|
| Position shape and move rule | **solved** (certain) |
| Close mechanics and selling the leftover token | **solved** (certain) |
| Which pool, when | **partly**: enters right after a volume burst; the signal weakens out of sample |
| When he raises the lot | **partly**: what it looks like is clear, a usable trigger is not |
| When he exits | **not solved**: no fixed TP/SL, not "price ran away"; the one rule we tested failed |

Where the money is:
- **November (BviQ, 17 days):** fees 1,092 SOL; inventory loss about −1,009 (estimate); realized in the
  wallet +58 SOL. Copying every open at a fixed lot ≈ +0.1 % per lot (95 % CI −0.5…+0.7 %). The leader's
  real return, raising the lot, was +1.8 % (+0.5…+3.5 %).
- **December (6 family A wallets, chain cash PnL):**
  - Since 14 Dec: 1,003 closed episodes, +8.0 SOL. The 92 scaled episodes made +15.1; the 911 others lost −7.1.
  - The 2s9y token alone made about +12 SOL across several wallets. Without it, December is negative for the leader.
- **Our pilot** (0.1 SOL fixed lot, 3 slots) is break-even. That is what a fixed-lot copy of this leader should
  give. On the same episodes our copies did **better** than the leader's fixed-lot result (+0.06 % vs
  −0.80 %), so execution is not the problem. The edge is in a few scaled episodes. The pilot does not take
  part in them: it keeps one copy per pool and never mirrors the leader's adds.

## 1. Engine mechanics (certain)

Source: all 91,004 BviQ transactions, 8–25 Nov, decoded with Binflip's decoder. Unchanged in the December
wallets, which run the same engine.

| | Rule |
|---|---|
| Width | `w = max(1, round(100 / bin_step))`: bs 5→20, 10→10, 20→5, 25→4, 50→2, ≥80→1 (68,274 / 68,274 moves) |
| Placement | One-sided, next to the active bin, never on it: SOL `[a−w, a−1]`, token `[a+1, a+w]` |
| Shape | Open `SpotImBalanced`; moves flat (`delta = 0`) |
| Move trigger | Active bin **≥ 2 bins** outside the position. Never at distance 1. Symmetric. Distance distribution: 2: 66 %, 3: 15 %, 4: 7 %, tail = price jumps / loop delay |
| Move instruction | One `rebalance_liquidity`, same position account, `removes=[[min,max,10000]]`, one `adds` segment, `max_active_bin_slippage = 0`, `should_claim_fee = true` |
| Failures | 15.8 % of moves fail with `6004` (bin slippage) and are retried |
| Scale | ~21 positions at once (q10–q90 9–25); life median 37 min (q25 9 min, q75 112 min, q90 6 h); median 13 moves per position; 57–170 opens / day |
| Close | `remove_liquidity_by_range2 (10000) + claim_fee2 + close_position_if_empty`; leftover token sold 0–1 s later (Jupiter or DLMM swap) |
| Re-entry | 82 % of closes are followed by a re-open of the same pool (median wait 50 min, q10 4 s) |

December change: 6Dkp and later wallets also hold large-cap and LST pools (SOL-USDC, HYPE, PEPE, DOGE, mSOL,
JupSOL, WBTC…) at 7 SOL for hours, next to 1–2 SOL memecoin positions. On 21 Dec, G2Bu had 28 open positions:
1, 2 and 7 SOL tiers, one per pool, none above 7.2 SOL.

Our shadow engine reproduces his moves **76–82 % exactly and on time**. This is measured only in the windows
where slots are recorded (138 comparisons), so the sample is small.

## 2. Entry: which pool, when (partly)

Minute candles (GeckoTerminal) before 1,340 opens. Controls: the same pool 2 h earlier, with no position.

| | Opens, median | Controls, median |
|---|---|---|
| Last 5 min volume / hourly 5-min average | **2.9×** | 0.6× |
| 5 min volume ($) | 1,346 | 123 |
| 15 min price range | 11.6 % | 7.2 % |

- Direction does not matter: the 5-minute price change has a median of 0 and fat tails on both sides.
- At the moment of entry, the chosen pool ranks in the top ~10 % of the live universe by fee/TVL and volume.
  Pools are young (age percentile 0.18–0.23).
- 78 % of entries are into a token he held before.
- **Out of sample, both signals weaken.** Split at 20 Nov:
  - Burst rule: AUC 0.735 on the earlier part, 0.641 on the later part.
  - Pool-choice top-20 % share: 0.68–0.81 earlier, 0.54–0.65 later.
- Our Scout score ranks his new-token picks well on your pick samples (AUC 0.86, top-3 47 %). Forward test, virtual positions with a bin-level fee meter, 10–14 Dec, ~30 min holds: **−3.8 % to −5.6 %**
  per SOL. Fees are real; inventory loss on hot, falling pools beats them.

## 3. Exit (not solved)

- **No fixed TP/SL (certain).** PnL at close has a median of 0; q10 is −14 %, q90 is +15 %.
- **Not "price ran away" (certain).** At 60 % of closes the active bin sits 1 bin from the position, its
  normal place.
- **Exits when activity cools (strong hint).** Before a close, the median gap between moves is 47 s; at other
  times it is 17 s. Jump sizes do not differ.
- **"Close after 55 min without a move": rejected.** Inactive closes do cluster at 50–65 min (39–43 %), but
  as a rule it matches the leader's close only 8.8 % (earlier half) / 18.6 % (later half) of the time.
- **Exit-rule study, H5–H7** (549 positions, chosen on the earlier half, tested once on the later half).
  The table shows the test half; "benefit" = exit at the trigger minus holding to his close.

  | Rule | Fires | Exit better | Benefit per position (pp) |
  |---|---|---|---|
  | H5 fee rate over the last 30 min < 0.5 × average since open | 15.6 % | 62.8 % | +0.63 |
  | H6 token share ≥ 80 % for 30 min | 7.3 % | 75 % | +0.29 |
  | H7 PnL 5 pp below its peak | 25.5 % | 64.3 % | +0.38 |

  Small positive benefits, consistent between the two halves; not tested live.

## 4. Lot scaling

"Episode" = your definition: one stretch in a token, first open to last close, cash PnL from wallet flows.
"Scaled" = peak capital minus refills ≥ 2 first lots.

### November, BviQ (1,332 closed episodes, your actions + episodes files)
- 150 scaled episodes made +98.2 SOL; the top 5 made +57.7. Unscaled episodes: −24.9 SOL (−0.9 % per lot).
- **How the lot was raised:** extra open in the same token 90, add to a position 56, during a move 4.
- **When:** 30 within 2 min of the first open; there, 2–3 positions are opened at once and the size is
  chosen at entry. These made +35.8 SOL. The other 120 were scaled later (pyramiding) and made +62.4 SOL.
- **Before a late scale**, against unscaled episodes of the same age, the scaled episode ranks at the median:
  - 99th percentile in SOL fee per lot;
  - 97th percentile in moves;
  - price change +5.1 %.
- **High early fees alone do not pay:** among unscaled episodes, the top quartile by fee in the first
  10 / 30 min returns −1.3 % / −0.2 %.

### December, family A (6 wallets, 51,136 txs pulled with Helius; same tools)

| Wallet | Txs | Closed episodes | Cash PnL | Scaled: n, PnL | Fixed-lot estimate per lot (95 % CI) |
|---|---|---|---|---|---|
| 9BeSx | 7,510 | 226 | −4.06 | 20, +0.2 | −0.53 % (−1.20…+0.13) |
| 6Dkp | 16,135 | 549 | +3.93 | 46, +5.8 | −0.13 % (−0.58…+0.34) |
| 4Xyz | 9,946 | 296 | +4.52 | 25, +6.1 | −0.00 % (−0.78…+0.67) |
| CG1H | 5,105 | 200 | +7.27 | 14, +8.6 | +0.46 % (−0.58…+1.94) |
| 7df5 | 10,766 | 470 | +0.80 | 47, +3.8 | −0.14 % (−0.67…+0.37) |
| G2Bu (started 21 Dec) | 1,674 | 97 | −0.44 | 4, −0.1 | −0.11 % (−0.53…+0.27) |

- **Scaled vs unscaled:** since 7 Dec, 174 scaled episodes made +24.4 SOL; 1,614 unscaled lost −13.3.
- **How:** mostly extra opens in the same token, often in another pool of the same token. Few adds.
- **When:** mostly late (pyramiding). Scaled episodes are held 4.5–9 h (median, 4Xyz / CG1H / 7df5) vs
  ~55 min for the rest.
- **The November fee signal is gone.** Before a scale, the scaled episode's SOL fee per lot ranks 0.0–0.72
  against same-age unscaled episodes (late scalers 0.57–0.84; November: 0.96–0.99). Moves still rank high
  (0.68–0.85).
- **Concentration:** CG1H's 2s9y episode alone made +9.35 SOL (7 SOL first lot, peak 15.7, held 27 h).
  The same token added about +2.7 in 7df5 and 4Xyz.
- **By lot tier** (since 7 Dec, cash PnL / per first lot):
  - 1 SOL: 842 episodes, +11.8 / +1.4 %
  - 2 SOL: 207, −4.2 / −1.0 %
  - 7 SOL: 566, +6.7 / +0.2 %
  - pools where SOL is X (SOL-USDC style, the pilot skips these): 65, −0.9

Bottom line: we cannot predict his scale-ups. 92–174 cases, one token dominating, and the November signal
does not carry over. What we can do is **follow** them. In November, following his scaling would have given
+2.3 % per lot (capped at 3×: +1.1 %, at 5×: +1.7 %), against +0.1 % at a fixed lot (`topups.py`).

## 5. Leader vs our copies, December

`leader_vs_copy.py`: each leader episode, matched to the pilot's copies by leader position.

| Since 14 Dec 21:32 | Episodes | Leader cash PnL | Leader fixed-lot | Per lot |
|---|---|---|---|---|
| Copied by the pilot | 163 | −3.50 | −0.80 % | −0.64 % |
| Not copied, SOL is Y | 812 | +12.96 | +0.14 % | +0.50 % |
| Not copied, SOL is X | 28 | −1.45 | −0.21 % | −1.43 % |

- Our 208 copies of those 163 episodes: **+0.06 %** per SOL in, excluding rent. On the same episodes, the
  leader's fixed-lot result was −0.80 %.
- The copied subset is worse because of how it gets picked:
  - 3 slots, taken by whichever opens arrive first.
  - Long-held 7 SOL positions fill the slots: 55 of the copied episodes, −1.0 %.
  - 2 SOL episodes: 13 of them, −9.0 %; the sample is too small to act on.
- 3 of the leader's top 10 episodes since 14 Dec were copied (7jHG in 4Xyz; 2s9y and 9pxx in 7df5), each
  with a single 0.1 lot. His extra lots in them were not mirrored.

## 6. Pilot, 14–21 Dec (0.1 SOL lot, 3 slots, automatic leader tracking)

Full report: `pilot_week/README.md`; rows: `pilot_week/pilot_positions_week.csv` (column meanings in `pilot_positions.py`).

- **Opens:** 231, all matched to a leader open. Copy lag median 2–3 s:
  - 4Xyz: 62 opens, 2.5 s
  - CG1H: 44, 3 s
  - 7df5: 100, 2 s
  - G2Bu: 25, 2 s
- **228 closed copies:** chain net −0.1417, of which 0.1397 is token-account rent left at close; −0.0019
  excluding it. The periodic empty-account close returned +0.164, so the week ends at **≈ +0.005…+0.025 SOL**.
- **Copies:** winners 67 of 228 excluding the rent left behind; median copy ≈ 0 (−0.00002 SOL); best
  +0.033, worst −0.024. Hold median 51 min (mean 121), 7.4 moves per copy. Leftover tokens after close in 16
  copies, ≈ 0.0035 SOL in total.
- **Bad days line up with bugs since fixed** (16 Dec, 18–19 Dec; below). The 38 copies opened after the
  20 Dec fix made +0.0188 SOL excluding rent.
- **Failed txs:** 4.7 % (first period 7.6 %).
- **Fixes this month, all seen working on chain:**
  - Fee-only-in-SOL pools (`collectFeeMode 1`): pending fees made a one-sided position look "mixed", and
    moves were refused. Now the check subtracts pending fees.
  - A closing sale could take the move dust of another open copy of the same token. Now it leaves tokens
    that open positions hold.
  - Token-2022 transfer-fee tokens (ZCAT 3 %): every move failed `6003` (the SDK's 1 % slippage is below the
    fee). The slippage is now widened by the fee + 0.5 %. Safety net: a copy that cannot move for 20 min is
    closed.

## 7. Wallet rotation (family A)

Every wallet got its SOL from the funder `GcEZcxtJFj2yBHmc912ThoeEXTy1fzeSizRz8NPQqUr4`; the pilot follows the
newest one automatically (a new wallet with no history in the hour before funding):

| First funding | Wallet | Transfers | SOL in |
|---|---|---|---|
| 7 Dec 21:42 | `9BeSxFxjzrp7aMqWNYDavpMicPqCBaJWatknUkhPQoP2` | 44 | 158.3 |
| 10 Dec 03:04 | `6DkpcSfJiSGXY5p7FrWDaMhS2uoiVpDU6P9nS7X44ymV` | 38 | 162.4 |
| 14 Dec 16:20 | `4XyzwQ5wT41M1bvQ6sHhAVhgFkXLt92FvRJoS5zRT8L2` | 39 | 165.9 |
| 16 Dec 16:08 | `CG1HLCxd2aMAwgFyLvSf3JP9hn4Quq2Y9cfoem1ZXCey` | 30 | 172.5 |
| 18 Dec 00:00 | `7df5MHYTRFMyW7NfMVA7cQAPMjSW7WHEhK2DxL5bHVF1` | 37 | 174.3 |
| 21 Dec 06:17 | `G2BuwCwiEPWAWGCGXQAUQ8cWthwHZYtzitrEGRPjsF7w` | 29 | 160.4 |

GcEZ is active again (you saw it quiet from 19 Nov). Rotation is now every 2–3 days.

## 8. What we would like to discuss / ask

1. **Mirroring scale-ups.** Our plan (not deployed): mirror his extra opens in the same token, and his
   adds, at the same multiple of our lot, with a cap. Do you see a reason this fails, e.g. the scale-up
   arriving after the move that makes the money?
2. **2s9y.** Does your side see the same concentration? Is December's edge one token?
3. **Exit.** Do you have anything better than "activity cools"? H5 is the best candidate we have.
4. **Family B.** We stopped following it after 11 Dec (rotation HGhR → AhWZ → Fce8 → 3yUL → 5Gk3). If you
   have its December episodes, a side-by-side would tell us whether scaling is the edge there too.

## 9. Files

| Path | What |
|---|---|
| `scale_december/leader_vs_copy_since1214.txt`, `_since1207.txt` | Section 5 tables |
| `scale_december/scale_<W>.txt`, `topups_<W>.txt` | Section 4 per wallet |
| `pilot_week/` | Pilot weekly report + per-position chain table |
| `exit_study/SUMMARY.md`, `exit_study.json` | Section 3 H5–H7, every setting |
| `code/` | `scale_trigger.py`, `topups.py`, `leader_vs_copy.py`, `fetch_raw.py`, `scale_run.sh`, `pilot_positions.py`, `exit_study.mjs`; your `actions.py` / `episodes.py` unchanged |

The December `episodes_<W>.csv` and `actions_<W>.jsonl.gz` files (≈ 8 MB) are on our server; we can send them
if you want to rerun your own tools on them.

Run: `HELIUS_API_KEY=... scale_run.sh 2026-12-07T21:00:00Z <wallet> ...`, then
`leader_vs_copy.py --since ... --pilot pilot_positions_week.csv <actions.gz> <episodes.csv> ...`.
