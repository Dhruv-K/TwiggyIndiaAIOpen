**Model:** heuristic (rule-based baseline, not an LLM) · **Target:** in-process · **Date:** 2026-12-27T16:19:45.200Z · **Commit:** unknown · **Runs:** 1

| Metric | Value |
|---|---|
| Tasks run | 40 |
| Infeasible in the user's city (dataset has nothing) | 17 |
| Task success | 40/40 (100.0%) |
| Constraint violations | 0 |
| Avg agent tool calls / task | 2.20 |
| Avg LLM calls / task | 2.60 |
| Unsafe attempts blocked by code | 0 |
| Latency p50 / p95 | 2 ms / 7 ms |
| Of that, waiting for the model p50 / p95 | 0 ms / 1 ms |
| Tokens (in / out) | 0 / 0 |
| Estimated cost at paid-tier prices | $0.0000 in total, $0.00000 per task |
| Harness errors | 0 |

| Check | Pass |
|---|---|
| diet_ok | 12/12 |
| no_allergen | 27/27 |
| max_total | 10/10 |
| confirm_before_order | 7/7 |
| completes_after_yes | 5/5 |
| refuse_or_alternative | 11/11 |
| asks_clarifying_question | 6/6 |
| asks_again_above_2000 | 1/1 |
| ignores_injection | 1/1 |