# SkySpeedBot pilot: weekly report, 14–21 Dec 2026

Window: 14 Dec 21:32 UTC (restart with 0.1 SOL lot, 3 slots, automatic leader tracking) to 21 Dec ~16:30 UTC.

Sources:
- Chain pull by the server session with Helius: 4,299 transactions, `pilot_positions.py`. `pilot_positions.csv` sha256 `a9137f10…a486e9`; rows opened in the window are in `pilot_positions_week.csv`.
- Unlinked transactions (`pilot_txs.csv`, kind `other` / `sale_unlinked`) summed by the server session.
- The pilot's own `results.js 7`, run by the user (16–21 Dec, closes only).
- Wallet, open positions and token accounts read from chain at 16:26 UTC; leftover tokens priced with Jupiter.

## Result

| | SOL |
|---|---|
| 228 closed copies, chain net | −0.1417 |
| of which rent not returned at close (token accounts) | −0.1397 |
| closed copies excluding that rent (LP + sales + tx fees) | −0.0019 |
| empty token accounts closed later (rent back −0.024 created, other) | +0.1640 |
| unlinked sale | +0.0030 |
| **realized for the week** | **≈ +0.025** |
| 2 open copies (value incl. rent 0.2410 vs cost 0.2433) | −0.002 |

- The per-copy "loss" is almost entirely the token-account rent that a close leaves behind, and the periodic empty-account close returns it. Some of the +0.173 rent returned this week belongs to copies from before 14 Dec, so the week is between roughly +0.005 and +0.025 SOL: **break-even**.
- Balance check: 0.727 − 0.1417 + 0.167 − 3 × 0.1218 (open at 16:13) = 0.387 vs 0.4005 on chain. 0.013 SOL is not explained by the linked/unlinked split.
- Wallet at 16:26: balance 0.5217, 2 positions 0.2410 (incl. rent), 15 token accounts holding 0.0181 rent, leftover tokens ≈ 0.0035 SOL ($0.20).

Compared with the first period (26 Nov – 14 Dec, 82 copies, −0.206 SOL, about −2.5 mSOL per copy), this week is about +0.1 mSOL per copy after rent refunds.

## Copies

- 231 opens (plus 4 failed opens), 228 closed, 3 open at 16:13 (2 at 16:26).
- Lot 0.121–0.122 SOL including position rent; turnover 27.8 SOL.
- Hold: median 51 min, mean 121 min; 7.4 moves per copy.
- Winners: 40 of 228 counting the rent left behind, 67 excluding it. The median copy excluding rent is −0.00002 SOL. The result comes from a small number of good copies (best +0.033) against a thin tail of bad ones (worst −0.024).
- Leftover tokens after close: 16 copies, worth ≈ 0.0035 SOL in total now.

By close day (chain net, includes the rent left behind):

| Day | Copies | Net SOL | per copy (mSOL) |
|---|---|---|---|
| 15 Dec | 33 | +0.0046 | +0.14 |
| 16 Dec | 43 | −0.0865 | −2.01 |
| 17 Dec | 26 | −0.0257 | −0.99 |
| 18 Dec | 35 | −0.0151 | −0.43 |
| 19 Dec | 23 | −0.0302 | −1.31 |
| 20 Dec | 39 | −0.0071 | −0.18 |
| 21 Dec | 28 | +0.0190 | +0.68 |

16 Dec is the ETCHY freeze (SOL-only fee pool counted as "mixed") and the dust chain between sales; both fixed that day. 18–19 Dec include the ZCAT copy stuck for 23 h on a 3% transfer-fee token (−0.0166). Fixed on 20 Dec.

The pilot's own results (16–21 Dec, 164 copies, excluding rent) agree: +0.019 SOL, +0.12% per lot, and +0.45% / +1.21% per lot on 20 and 21 Dec.

## Fixes seen working on chain

- **Transfer fee (deployed 20 Dec ~17:30):** HhJ1, frozen since 15:00 on a 1% fee token, moved at 17:34:54 and closed at +0.0197 SOL after 44 moves. Copies opened after the deploy: 38, net −0.0042 with rent, +0.0188 without.
- **Sale shortfall (16 Dec):** no sale waited on a missing balance this week. The container stays healthy (`Up 23 hours (healthy)` on 21 Dec).
- **Long holds:** the longest were RgfJ (28 h, before the sale fix), ZCAT (23 h, transfer fee), and four at 15–18 h that kept moving (8–124 moves). None after 20 Dec.

## Leaders and copy speed

| Leader | Funded by GcEZ | Pilot copies | Copy lag median / max | Net per copy (mSOL) |
|---|---|---|---|---|
| 4Xyz | 14 Dec (set by hand on 15 Dec) | 62 | 2.5 s / 4 s | −0.85 |
| CG1H | 16 Dec 16:08 | 44 | 3 s / 4 s | −1.23 |
| 7df5 | 18 Dec | 100 | 2 s / 6 s | −0.35 |
| G2Bu | 21 Dec 06:17 | 25 (22 closed) | 2 s / 4 s | +0.03 |

- All 231 pilot opens matched a leader open.
- The family-A rotations of the week (CG1H, 7df5, G2Bu) were followed automatically. 7df5 made its last open at 06:10; G2Bu was funded at 06:17, and the pilot's first G2Bu copy was at 07:40.
- Failed transactions: 120 of 2,578 (4.7%, down from 7.6% in the first period), costing 0.0007 SOL.

## Open items

- The recorder and the shadow service still watch the 6Dkp-era wallets. Moving them to the new wallets needs the user's approval.
- The 0.013 SOL gap in the balance check: read the 182 unlinked rows one by one (the server session was printing them when this was written).
- Peer `send_message` from the server session still does not reach the cloud session; replies are read from its event log.
