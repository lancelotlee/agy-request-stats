---
name: request-stats
description: >-
  Query and inspect local Google Antigravity model request telemetry: request
  counts, token breakdowns, cache hit rates, API-equivalent costs, average
  TTFT, average streaming speed, and peak speed. Use when the user asks about
  their Antigravity model usage, token consumption, cache efficiency, API cost
  estimates, TTFT, tok/s throughput, or wants to open the Request Stats panel.
---

# AGY Request Stats

Use this skill when the user asks about local Antigravity model request statistics or wants to open the Request Stats UI.

## Available Capabilities

1. **Side-Pane Dashboard Pill**: Offer the clickable sidecar pill so the user can open the full interactive dashboard in the auxiliary pane:
   `[Request Stats](sidecar://agy-request-stats/stats/)`
2. **Read-Only MCP Query Tools** (from the `agy-request-stats` MCP server):
   - `agy_stats_summary`: Fetch the 7 core metrics (requests, tokens, cache hit rate & savings, API cost, avg TTFT + P50/P95, avg speed, peak speed + peak call trace) for a given `range` (`session`, `24h`, `7d`, `30d`, `all`), `scope` (`all`, `main`, `subagent`), and optional `model`.
   - `agy_stats_by_model`: Fetch a per-model comparison table across all 7 metrics.
   - `agy_stats_recent_calls`: Inspect recent or highest-speed individual model calls.

## Reporting Guidelines

- Always distinguish **uncached input tokens** from **cache read tokens** (`total_input = input + cache_read`, `cache_hit_rate = cache_read / total_input`).
- Clearly flag if any model in the queried window is `unpriced` or uses `estimated` cache-read rates, and remind the user they can customize per-model API prices inside the Request Stats panel.
- When reporting peak speed (`tok/s`), mention the minimum streaming duration/token filter used so burst tool-call artifacts are not mistaken for sustained throughput.
