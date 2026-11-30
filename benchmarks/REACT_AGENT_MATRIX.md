# OUMV benchmark — react sandbox (measured)

> Model: `deepseek-chat` · reasoning: `default` · runs: 3 · budget: $5.0 · spent: $0.055181 · 2026-11-26T17:48:22Z

## Methodology

- Each arm starts from a throwaway copy of the `agent-dom` React benchmark sandbox with one deliberate regression.
- Correctness is the 12-assertion TaskManagerOracle (`npx tsx src/bin/oracle-runner.ts`), re-run after every agent step.
- Token and cost numbers come from the provider `usage` payload; prices are a pinned snapshot printed in the JSON artifact.
- `baseline` uses file/command tools only; `oumv` adds observe L3 (endpoint → handler source + version) and `applyEdit` `mode=patch` (hunks) served by the shipped OUMV adapter.

## Results

| Arm | Runs | Solved | Mean steps | Mean wall clock | Mean input tokens | Mean output tokens | Output / call | Output / solved | Reasoning / call | Cost |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline` | 9 | 9/9 | 4.8 | 14.7s | 17,541 | 1,574 | 329.5 | 1,574.1 | — | $0.0316 |
| `oumv` | 9 | 9/9 | 3.4 | 12.2s | 7,938 | 1,465 | 425.2 | 1,464.6 | — | $0.0235 |

## OUMV vs baseline

| Metric | Baseline | OUMV | Delta |
| :--- | ---: | ---: | ---: |
| Solved | 9/9 | 9/9 | — |
| Mean input tokens | 17,541 | 7,938 | -54.7% |
| Mean output tokens | 1,574 | 1,465 | -6.9% |
| Mean steps | 4.8 | 3.4 | -29.2% |
| Mean wall clock | 14.7s | 12.2s | -17.0% |
| Cost | $0.0316 | $0.0235 | -25.6% |

## Per-run detail

| Run | Arm | Task | Oracle before | Oracle after | Stop | Steps |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: |
| 1 | `baseline` | search-filter | 10/12 | 12/12 | solved | 6 |
| 1 | `oumv` | search-filter | 10/12 | 12/12 | solved | 3 |
| 1 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 5 |
| 1 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 4 |
| 1 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 4 |
| 1 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 |
| 2 | `baseline` | search-filter | 10/12 | 12/12 | solved | 5 |
| 2 | `oumv` | search-filter | 10/12 | 12/12 | solved | 3 |
| 2 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 5 |
| 2 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 5 |
| 2 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 4 |
| 2 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 |
| 3 | `baseline` | search-filter | 10/12 | 12/12 | solved | 5 |
| 3 | `oumv` | search-filter | 10/12 | 12/12 | solved | 3 |
| 3 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 5 |
| 3 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 4 |
| 3 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 4 |
| 3 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 |

## Protocol mechanics (deterministic, no model)

| Target | Discovery payload | Baseline search + read | Full file | Symbol / handler | Probe / read | Oracle run | Guard rejection |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `react` | 2247 chars | 3177 chars | 4483 chars | 634 chars | 1.0 ms | 874.12 ms | stale version → -32001 |

## Limits

- One model (`deepseek-chat`, temperature 0), one vendor; three tasks per target.
- The sandbox is small (a 141-line React store): discovery cost is lower than in a large repo, so
  these numbers are a floor for the discovery saving, not a ceiling.
- `oumv/verify` needs a live browser tab (it answers -32008 offline), so the React matrix
  confirms fixes with the oracle in both arms; the browser verify path is covered by certification.
- Mutation in OUMV v1.0 replaces the whole file, so edit-side token savings are not part of
  this matrix; the measured wins are discovery, verification and guarded writes.

