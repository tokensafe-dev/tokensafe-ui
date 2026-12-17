# OUMV benchmark — react sandbox (measured)

> Model: `deepseek-chat` · temperature 0 · runs: 5 per task per arm · 45 sessions · $0.1132 spent · 2026-12-17T11:20:27Z

## Methodology

- Each arm starts from a throwaway copy of the `agent-dom` React benchmark sandbox (`packages/benchmark`, TaskManager store + component) with one deliberate regression per task.
- Correctness is the 12-assertion TaskManagerOracle, re-run after every agent step.
- Three arms: `baseline` (file/command tools only), `tokensafe` (the product's MCP server: `smart_read_file` + `apply_edits` with inline verify), `oumv` (the shipped frontend OUMV controller over stdio, wire 1.11.0: `observe` + `applyEdit mode=patch`).
- Token and cost numbers come from the provider `usage` payload; prices are a pinned snapshot printed in the JSON artifact.

## Results

| Arm | Runs | Solved | Mean steps (min–max) | Mean input (cache-hit share) | Mean output | Output / call | Output / solved | Reasoning / call | Cost/run |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline` | 15 | 15/15 | 5.1 (4–6) | 21,259 (88%) | 1,611 | 313.7 | 1,610.5 | 0.0 | $0.0038 |
| `tokensafe` | 15 | 15/15 | 4.9 (4–6) | 15,558 (85%) | 654 | 132.7 | 654.5 | 0.0 | $0.0023 |
| `oumv` | 15 | 15/15 | 3.9 (3–8) | 9,240 (88%) | 561 | 142.7 | 561.3 | 0.0 | $0.0015 |

## Vs baseline

| Arm | Input | Output | Steps | Cost/run |
| :--- | ---: | ---: | ---: | ---: |
| `tokensafe` | -26.8% | -59.4% | -3.9% | -39.4% |
| `oumv` | -56.5% | -65.2% | -23.4% | -60.8% |

## Per task (means)

| Task | baseline input | tokensafe input | oumv input | baseline output | tokensafe output | oumv output | baseline steps | tokensafe steps | oumv steps |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `search-filter` | 13,588 | 20,004 | 11,938 | 1,540 | 849 | 687 | 4.0 | 5.6 | 4.8 |
| `optimistic-rollback` | 25,839 | 13,048 | 9,513 | 1,629 | 546 | 619 | 6.0 | 4.6 | 4.0 |
| `saving-indicator` | 24,349 | 13,621 | 6,270 | 1,662 | 569 | 378 | 5.4 | 4.6 | 3.0 |

## Per-run detail

| Run | Arm | Task | Oracle before | Oracle after | Stop | Calls | Input | Output | Cost |
| ---: | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |
| 1 | `baseline` | search-filter | 10/12 | 12/12 | solved | 4 | 13,590 | 1,542 | $0.0028 |
| 1 | `tokensafe` | search-filter | 10/12 | 12/12 | solved | 6 | 23,733 | 766 | $0.0033 |
| 1 | `oumv` | search-filter | 10/12 | 12/12 | solved | 8 | 22,892 | 1,035 | $0.0031 |
| 1 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 25,226 | 1,616 | $0.0048 |
| 1 | `tokensafe` | optimistic-rollback | 11/12 | 12/12 | solved | 4 | 10,841 | 488 | $0.0017 |
| 1 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 4 | 9,289 | 576 | $0.0016 |
| 1 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 6 | 28,952 | 1,761 | $0.0055 |
| 1 | `tokensafe` | saving-indicator | 11/12 | 12/12 | solved | 5 | 15,224 | 557 | $0.0022 |
| 1 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 | 6,393 | 396 | $0.0011 |
| 2 | `baseline` | search-filter | 10/12 | 12/12 | solved | 4 | 13,588 | 1,540 | $0.0031 |
| 2 | `tokensafe` | search-filter | 10/12 | 12/12 | solved | 6 | 21,456 | 832 | $0.0031 |
| 2 | `oumv` | search-filter | 10/12 | 12/12 | solved | 4 | 9,077 | 605 | $0.0015 |
| 2 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 26,876 | 1,689 | $0.0048 |
| 2 | `tokensafe` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 18,122 | 699 | $0.0024 |
| 2 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 16,072 | 977 | $0.0024 |
| 2 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 5 | 21,246 | 1,588 | $0.0040 |
| 2 | `tokensafe` | saving-indicator | 11/12 | 12/12 | solved | 4 | 11,533 | 482 | $0.0016 |
| 2 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 | 6,393 | 396 | $0.0011 |
| 3 | `baseline` | search-filter | 10/12 | 12/12 | solved | 4 | 13,588 | 1,540 | $0.0028 |
| 3 | `tokensafe` | search-filter | 10/12 | 12/12 | solved | 6 | 20,879 | 1,008 | $0.0032 |
| 3 | `oumv` | search-filter | 10/12 | 12/12 | solved | 4 | 10,033 | 700 | $0.0020 |
| 3 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 25,226 | 1,620 | $0.0038 |
| 3 | `tokensafe` | optimistic-rollback | 11/12 | 12/12 | solved | 5 | 15,023 | 585 | $0.0020 |
| 3 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 3 | 6,457 | 482 | $0.0011 |
| 3 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 5 | 21,338 | 1,642 | $0.0037 |
| 3 | `tokensafe` | saving-indicator | 11/12 | 12/12 | solved | 5 | 15,216 | 553 | $0.0019 |
| 3 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 | 6,393 | 398 | $0.0010 |
| 4 | `baseline` | search-filter | 10/12 | 12/12 | solved | 4 | 13,588 | 1,540 | $0.0028 |
| 4 | `tokensafe` | search-filter | 10/12 | 12/12 | solved | 5 | 16,980 | 688 | $0.0026 |
| 4 | `oumv` | search-filter | 10/12 | 12/12 | solved | 4 | 8,613 | 489 | $0.0014 |
| 4 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 25,226 | 1,614 | $0.0037 |
| 4 | `tokensafe` | optimistic-rollback | 11/12 | 12/12 | solved | 4 | 10,838 | 487 | $0.0017 |
| 4 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 4 | 9,289 | 576 | $0.0014 |
| 4 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 6 | 28,962 | 1,744 | $0.0045 |
| 4 | `tokensafe` | saving-indicator | 11/12 | 12/12 | solved | 5 | 15,240 | 756 | $0.0022 |
| 4 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 | 6,085 | 351 | $0.0010 |
| 5 | `baseline` | search-filter | 10/12 | 12/12 | solved | 4 | 13,588 | 1,540 | $0.0028 |
| 5 | `tokensafe` | search-filter | 10/12 | 12/12 | solved | 5 | 16,970 | 951 | $0.0030 |
| 5 | `oumv` | search-filter | 10/12 | 12/12 | solved | 4 | 9,077 | 605 | $0.0015 |
| 5 | `baseline` | optimistic-rollback | 11/12 | 12/12 | solved | 6 | 26,639 | 1,605 | $0.0041 |
| 5 | `tokensafe` | optimistic-rollback | 11/12 | 12/12 | solved | 4 | 10,418 | 470 | $0.0017 |
| 5 | `oumv` | optimistic-rollback | 11/12 | 12/12 | solved | 3 | 6,457 | 482 | $0.0011 |
| 5 | `baseline` | saving-indicator | 11/12 | 12/12 | solved | 5 | 21,246 | 1,577 | $0.0034 |
| 5 | `tokensafe` | saving-indicator | 11/12 | 12/12 | solved | 4 | 10,892 | 495 | $0.0017 |
| 5 | `oumv` | saving-indicator | 11/12 | 12/12 | solved | 3 | 6,085 | 351 | $0.0009 |

## Limits

- One model (`deepseek-chat`, temperature 0), one vendor; three tasks, five runs per cell: the min–max step range in the table is the honest spread.
- The sandbox is small (a 141-line React store): discovery cost is lower than in a large repo, so these numbers are a floor for the discovery saving, not a ceiling.
- The frontend OUMV controller runs headless over stdio (no browser tab), so its `verify` probe is not advertised and the oracle confirms each fix; the harness negotiates the current wire 1.11.0 session handshake.
- Both arms edit with a hunk under the same OCC contract; every tool schema is re-sent in every request and the arms do not declare the same number of tools — that difference is part of what is measured.
- One model alias per report: `deepseek-chat` can change under the same name, so compare arms inside one report, never across reports.
