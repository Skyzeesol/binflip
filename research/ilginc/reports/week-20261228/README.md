# SkySpeedBot pilot: weekly report, 21–28 Dec 2026

Window: copies opened from 21 Dec 16:30 UTC to 28 Dec 17:08 UTC. Lot 0.1 SOL, 3 slots, automatic leader tracking. Family B (funder `3vc8…`) was added on 25 Dec 15:56 UTC.

Sources:
- Chain pull by the server session with Helius (`~/ilginc/answers/pilot-20261228/` on the VPS, runner `~/ilginc/tmp/pilot_pull_20261228.sh`): botscan 6,759 signatures since 26 Nov (396 failed), `pilot_positions.py` (530 positions), `leader_lag.mjs` (`pairs_w52.json`).
- Funder scans of `GcEZ…` (218 signatures) and `3vc8…` (79) for transfers of 0.5 SOL or more since 21 Dec 16:30. All transactions read.
- Wallet, open positions and token accounts read from chain at 28 Dec 20:09 UTC; leftover tokens priced with Jupiter.
- The pilot's own logs (`mm-data`) could not be read by the server session (no permission), so skip reasons and the `.env.mm` values are inferred from chain data only.

## Result

| | SOL |
|---|---|
| 204 closed copies, chain net | −0.1265 |
| of which rent not returned within the copy's own transactions | −0.1228 |
| closed copies excluding that rent | −0.0037 |
| unlinked "other" transactions (161, about +0.002 each, rent refunds) | +0.1426 |
| 3 open copies (value 0.2974 + rent 0.0637 vs cost ≈ 0.365) | ≈ −0.004 |
| **wallet total, 21 Dec 16:26 → 28 Dec 20:09** | **0.784 → 0.764 (−0.020)** |

- Wallet total = SOL balance + open positions with rent + token-account rent + leftover tokens. 21 Dec: 0.5217 + 0.2410 + 0.0181 + 0.0035. 28 Dec: 0.3821 + 0.3611 + 0.0181 + 0.0031 (2 tokens unpriced). No deposits or withdrawals are known in the window.
- The split by copy gives between −0.004 and +0.016 for the week; the wallet total gives −0.020. As last week, a part of the rent refunds cannot be tied to a copy, so the wallet total is the number to trust. **The week is break-even to slightly negative: about −2.6% of the wallet, −0.1 mSOL per copy.**
- Since the start of automatic tracking (14 Dec): week 1 ≈ +0.005…+0.025, week 2 ≈ −0.020. Two weeks together are flat.

## By day and family

Closed copies by close day. "Ex-rent" = chain net + (rent paid − rent recovered).

| Day | Family | Copies | Chain net | Ex-rent | Winners | Mean hold (min) | Moves |
|---|---|---|---|---|---|---|---|
| 21 Dec | A | 24 | −0.0440 | −0.0325 | 6 | 30.7 | 249 |
| 22 Dec | A | 38 | −0.1233 | −0.0987 | 7 | 93.8 | 253 |
| 23 Dec | A | 34 | −0.0289 | −0.0121 | 6 | 66.5 | 173 |
| 23 Dec | B | 2 | −0.0040 | −0.0024 | 0 | 3.4 | 15 |
| 24 Dec | A | 10 | −0.0446 | −0.0369 | 0 | 147.4 | 91 |
| 24 Dec | B | 1 | −0.0008 | −0.0000 | 0 | 19.8 | 4 |
| 25 Dec | A | 32 | +0.1205 | +0.1428 | 8 | 273.9 | 413 |
| 26 Dec | A | 23 | +0.0043 | +0.0187 | 5 | 163.8 | 84 |
| 26 Dec | B | 1 | −0.0000 | −0.0000 | 0 | 74.5 | 0 |
| 27 Dec | A | 16 | −0.0026 | +0.0074 | 3 | 279.9 | 136 |
| 27 Dec | B | 6 | −0.0052 | −0.0021 | 0 | 99.2 | 16 |
| 28 Dec | A | 16 | +0.0032 | +0.0126 | 3 | 130.0 | 150 |
| 28 Dec | B | 1 | −0.0011 | −0.0003 | 0 | 460.0 | 13 |
| **Total** | **A** | **193** | **−0.1154** | **+0.0012** | **38** | 140.5 | 1,549 |
| **Total** | **B** | **11** | **−0.0111** | **−0.0049** | **0** | 105.1 | 48 |

Before / after B was added (by open time, 25 Dec 15:56 UTC):

| Period | Family | Copies | Chain net | Ex-rent | mSOL per copy (ex-rent) | Winners |
|---|---|---|---|---|---|---|
| Before | A | 131 | −0.1213 | −0.0431 | −0.33 | 26 |
| Before | B | 3 | −0.0048 | −0.0025 | −0.83 | 0 |
| After | A | 62 | +0.0060 | +0.0443 | +0.71 | 12 |
| After | B | 8 | −0.0063 | −0.0024 | −0.30 | 0 |

By leader (copies / chain net): G2Bu 70 / −0.1592, DdCb 40 / +0.0620, DU8p 55 / −0.0294, 5XwF 28 / +0.0112, AT98 3 / −0.0048, 9NoH 8 / −0.0063.

- 22 Dec was the worst day (−0.12 on 38 copies), almost all on G2Bu. 25 Dec was the best (+0.12 on 32 copies). Without those two days the week is near zero.
- Winners: 38 of 204 (19%). As last week, the result comes from a few good copies against many small losers.
- B: 11 copies, no winner, about −0.5 mSOL per copy ex-rent. Too few to judge.

## Leader tracking

- **All 207 opens matched a leader open; median copy lag 3 s.** Family A 194 (G2Bu 70, DU8p 55, DdCb 40, 5XwF 29), family B 13 (9NoH 10, AT98 3).
- Correction to the 25 Dec note: the "likely leaders" 6nGE and 4tYS given then for DLoC… and 9aXp… were wrong; both are DU8p copies (many transactions were unreadable that day on the public RPC).

New wallets funded by the two funders (0.5 SOL or more):

| Family | Wallet | First funding | Leader's first open | Pilot's first copy |
|---|---|---|---|---|
| A | G2Bu | 21 Dec 17:21 (history since 06:17) | before the window | 21 Dec 07:40 |
| B | AT98 | 22 Dec 23:45 | 23 Dec 04:45 | 23 Dec 14:32 (+9 h 47 min) |
| A | DdCb | 23 Dec 01:19 | 23 Dec 01:24 | 23 Dec 02:03 (+39 min) |
| B | 9NoH | 24 Dec 19:21 | 24 Dec 19:28 | 26 Dec 19:21 (+48 h) |
| A | DU8p | 25 Dec 00:45 | 25 Dec 00:47 | 25 Dec 02:00 (+1 h 13 min) |
| A | **5XwFHMcomYfkbtKyhBADHtRwVimAetMCqgKYYq6353GZ** (new) | 27 Dec 01:40 | 27 Dec 02:05:28 | 27 Dec 02:05:29 (+1 s) |

- **Family A rotation works:** every new wallet was followed the same day, the newest (5XwF) within one second of its first open.
- **Family B is starved, not missed.** 9NoH's first copy came 27.5 h after B was added. The 173 `open_skipped` lines the user pasted for 25 Dec were all `max_positions`, and chain data shows why: 3 copies were open 89.6% of the time, and when 3 were open the mix was AAA 172 times, AAB 22, ABB 3.
- AT98 (before B was configured) and the 9NoH gap before 25 Dec 15:56 are expected: the pilot only watched family A then.
- No new B wallet since 25 Dec 13:18 (no 0.5 SOL transfer from `3vc8…`).

## Per-family slots (`MM_MAX_PER_FAMILY`)

Not deployed, as far as chain data shows: concurrent open copies never exceeded 3, and AAA still appears after the code was pushed (e.g. 28 Dec 06:40–07:10). With `MM_MAX_POSITIONS=4` and `MM_MAX_PER_FAMILY=2`, a fourth copy and no AAA would be visible.

## Wallet now (28 Dec 20:09 UTC)

- SOL 0.3821. Open: 3tjAQy… 0.1001 (in range), CtQKdU… 0.0999 (out of range, all SOL), DW6n7t… PEPE, 9NoH copy, 0.0974 (out of range, all token).
- 15 token accounts holding 0.0181 rent; leftover tokens ≈ 0.0031 SOL, 2 unpriced.

## Recommendation (28 Dec)

Continue for one more week only with the per-family slots deployed; otherwise stop.

- Leader tracking is not the problem: rotations are caught in seconds and every open is matched.
- Copying at a fixed 0.1 SOL lot earns about nothing after costs: two clean weeks are flat (+0.005…+0.025, then −0.020). The leader's profit comes from the positions where it scales its lot up (lot study, `ibrahim-20261222`); a fixed small lot does not capture that.
- One more week costs little (the worst week since the fixes is −0.02 SOL) and answers the one open question: does family B add anything when it gets slots? Without the deploy, another week repeats this one.
- Stop rule for 4 Jan: stop if the wallet total is below 0.72 SOL, or if the week is negative and B still has no winners. Do not raise the lot on this evidence.

## Open items

- `MM_MAX_PER_FAMILY` deploy (the user's step).
- Skip reasons and settings come from chain inference only; the server session cannot read `mm-data`.
- Scheduled reminders bound to the cloud session fail with `ACCESS_DENIED` since 21 Dec (the session can only be opened from trusted devices); a fresh-session routine is needed instead.
