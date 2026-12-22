# Exit study (H5–H7) on the leader's closed positions (BviQ, Nov)

549 positions; train 274 / test 275, split by open time at 2026-11-22T09:23:55Z. Exit cost: 1 % of the token
part. No trigger in the first 10 min. Benefit = result of exiting at the trigger − result of holding to the
leader's close, in percentage points of capital (> 0: the exit was better). Rule definitions: `../code/exit_study.mjs`.

| Rule | Chosen on train | Test: fired | Test: exit better | Test: mean benefit when fired (pp) | Test: median | Test: benefit per position (pp) |
|---|---|---|---|---|---|---|
| H5 fee rate drop | r 0.5, W 30 min | 43/275 (15.6 %) | 62.8 % | 4.00 | 1.62 | 0.625 |
| H6 token share high | s 80 %, D 30 min | 20/275 (7.3 %) | 75 % | 4.04 | 3.33 | 0.294 |
| H7 drawdown from peak | d 5 pp | 70/275 (25.5 %) | 64.3 % | 1.50 | 2.19 | 0.382 |

All settings, train → test benefit per position:

| Rule | Setting | Train | Test |
|---|---|---|---|
| H5 | r 0.1, W 30 | 0.194 | 0.303 |
| H5 | r 0.1, W 60 | 0.178 | 0.121 |
| H5 | r 0.25, W 30 | 0.310 | 0.341 |
| H5 | r 0.25, W 60 | 0.184 | 0.254 |
| H5 | r 0.5, W 30 | 0.359 | 0.625 |
| H5 | r 0.5, W 60 | 0.161 | 0.447 |
| H6 | s 80/95, D 15 | 0.187 | 0.366 |
| H6 | s 80/95, D 30 | 0.193 | 0.294 |
| H6 | s 80/95, D 60 | 0.089 | 0.262 |
| H7 | d 3 | 0.333 | 0.559 |
| H7 | d 5 | 0.370 | 0.382 |
| H7 | d 10 | 0.085 | −0.025 |

Full per-setting detail: `exit_study.json`.
