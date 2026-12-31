# Realism targets

Objective goals for the generated trees. Measured by `src/qa/` (report: `QA_REPORT=1 npx vitest run tests/qa --maxWorkers=2` writes `qa/realism-report.md`).
This file lists the **spine** targets (K12); the mesh, fork and crotch targets are printed with their limits in the report.

## Spine (`src/qa/spineMetrics.ts`)

The skeleton polyline is turned into a Catmull-Rom curve and resampled at 128 equal arc-length steps, so the numbers do not depend on how many segments the mesher kept.

| Metric | Definition | Target (natural branches) |
|---|---|---|
| Tortuosity | arc length / end-to-end distance | 1.02 - 1.40 |
| Curvature spectrum slope | log-log slope of the power spectrum of the curvature (white noise 0, 1/f -1) | -2.2 ... -0.7 |
| Max curvature change | largest change of curvature between neighbouring samples / RMS curvature (a kink gives a large value) | < 3 |
| Straight-run median / max | length of the runs with curvature below 1/3 of the mean, as a fraction of the spine | reported (Jink raises it) |
| Taper monotonicity | share of segments whose radius does not grow towards the tip | > 0.9 (Reaction wood is applied by the mesher, so it does not change the spine radius) |

`tests/qa/spineMetrics.test.ts` checks the targets for six parameter sets (oak, birch, pine, willow, acacia, baobab) and prints the original noise next to the natural defaults.
