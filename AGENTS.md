# AGENTS.md

Instructions for AI coding agents working on **AGY Request Stats** (`agy-request-stats`), a zero-dependency local Google Antigravity plugin for model request analytics.

## 1. Project Overview & Architecture

`agy-request-stats` tracks 7 local Antigravity model request metrics without external npm dependencies (requires Node.js with built-in `node:sqlite` and global `WebSocket`, verified on Node.js 22.5+ / 26.x):

1. **Request count** (`main` vs `subagent` breakdown)
2. **Tokens** (`input` uncached, `cache_read`, `cache_write`, `output`)
3. **Cache hit rate & savings**
4. **API-equivalent cost** (USD, configurable per-model rates)
5. **Average TTFT** (plus P50 / P95)
6. **Average streaming speed (`tok/s`)** (token-weighted, burst-filtered by default)
7. **Peak streaming speed (`tok/s`)** (plus P95 and clickable peak call trace)

### Repository Layout

```text
plugin.json                       # Antigravity plugin manifest (strict schema)
mcp_config.json                   # Registers stdio MCP server (agy-request-stats)
assets/logo.svg                   # Dual-theme plugin icon
skills/request-stats/SKILL.md     # Agent skill for sidecar pill & MCP query tools
mcp/server.mjs                    # Read-only stdio JSON-RPC 2.0 MCP server
sidecars/stats/
  sidecar.json                    # Sidecar manifest (aux_pane UI entrypoint)
  main.mjs                        # Sidecar entrypoint (collector + HTTP server + optional CDP)
  lib/
    paths.mjs                     # Resolves PLUGIN_ROOT, PLUGIN_DATA, brainDir, stats.db
    ls-client.mjs                 # Connect HTTP+JSON client for local Antigravity Language Server
    store.mjs                     # node:sqlite (DatabaseSync, WAL mode) ledger
    collector.mjs                 # Multi-source incremental collector + live model sync
    pricing-defaults.json         # Verified baseline USD/1M token rates for built-in AGY models
    pricing.mjs                   # Pricing engine (live AGY sync + non-destructive overrides/archiving)
    metrics.mjs                   # Pure 7-dimension aggregation, bucketing, and CSV export
    settings.mjs                  # Persistent settings in PLUGIN_DATA/settings.json
    server.mjs                    # Loopback HTTP server for side-pane dashboard & JSON/CSV API
    cdp-bridge.mjs                # Optional experimental CDP capsule bridge (disabled by default)
  ui/
    index.html                    # Native side-pane dashboard (vanilla HTML/CSS/JS + SVG charts)
    capsule.js                    # Experimental bottom composer capsule script (opt-in only)
  test/
    collector-store.test.mjs
    metrics.test.mjs
    pricing.test.mjs
    server-cdp-mcp.test.mjs
```

## 2. Core Data Contracts & Invariants

Respect these invariants when modifying collection, storage, pricing, or aggregation logic:

- **Zero external runtime dependencies**: Use only Node.js built-ins (`node:sqlite`, `node:http`, `node:fs`, `node:crypto`, `node:test`, etc.) and vanilla browser JS/SVG. Do not introduce `package.json` runtime dependencies or build steps unless explicitly requested.
- **Token accounting semantics**:
  - `input_tokens` / `usage.inputTokens` represents **uncached new input only**.
  - `total_prompt_tokens = input_tokens + cache_read_tokens`.
  - `cache_hit_rate = cache_read_tokens / (input_tokens + cache_read_tokens)`.
  - Never subtract `cache_read_tokens` from `input_tokens`.
- **Upgrading `transcript_fallback` to `ls_rpc`**:
  - `collector.mjs` discovers conversations from three sources: `GetAllCascadeTrajectories`, paginated `product.v1.ConversationService/ListConversations` (`includeArchived: true`), and scanning `brain/<uuid>`.
  - Fallback records parsed from `transcript.jsonl` must keep `synced_call_offset = 0` so a subsequent `ls_rpc` sync replaces fallback rows cleanly from offset `0` without double-counting.
- **Orthogonal filtering**:
  - `conversationScope` (`current` | `all`) and `range` (`today` | `24h` | `7d` | `30d` | `90d` | `all`) are independent axes.
  - Legacy `range: "session"` must remain supported as an alias for `conversationScope: "current"` + `range: "all"`.
  - `current` scope includes both the active conversation and its child subagents (`mc.cascade_id = ? OR c.parent_id = ?`).
- **Live model sync & pricing**:
  - Active pricing rows follow Antigravity's live built-in models synced via `GetCascadeModelConfigData` (`parseModelConfigData` merges reasoning-tier variants and skips composite `Orchestrator` entries).
  - Never overwrite user price overrides in `PLUGIN_DATA/pricing-overrides.json`.
  - Historically observed models removed from live config must be retained in `archivedEntries` rather than deleted.
  - Never fabricate unverified API pricing; keep unpriced models explicitly flagged (`unpriced`) and estimated cache-read rates explicitly marked (`cacheReadEstimated`).
- **Time-series chart bucketing**:
  - Align buckets to **local timezone** hours/days (`computeTimeSeries` in `sidecars/stats/lib/metrics.mjs`), backfill continuous empty slots, and return `granularity: "hour" | "day"`.
  - Single-day windows render hour labels (`HHh`); multi-day windows render date labels (`MM/DD`).
- **Experimental CDP capsule stays off by default**:
  - `DEFAULT_SETTINGS.capsuleEnabled` in `sidecars/stats/lib/settings.mjs` must remain `false`.
  - Never patch Antigravity installation binaries (`app.asar` or host files).

## 3. Antigravity Plugin & Security Constraints

- **`plugin.json` strictness**: Keep only valid Antigravity manifest keys (`name`, `displayName`, `description`, `version`, `logo`, `suggestedPrompts`). Unknown fields can break plugin loading.
- **Windows file-lock safety**: `sidecars/stats/main.mjs` calls `process.chdir(paths.dataDir)` on startup so the running sidecar never locks the plugin installation directory during updates/uninstalls. Preserve this behavior.
- **Loopback & auth boundaries**:
  - Sidecar HTTP server (`sidecars/stats/lib/server.mjs`) must bind strictly to `127.0.0.1` and verify `ANTIGRAVITY_SIDECAR_UI_TOKEN` via `timingSafeEqual`.
  - MCP server (`mcp/server.mjs`) is **read-only** against `PLUGIN_DATA/stats.db` (with read-only `transcript.jsonl` fallback).
- **No personal data in repo**: Never commit `stats.db`, `*.db-wal`, `*.db-shm`, `settings.json`, `pricing-overrides.json`, local paths, tokens, or conversation UUIDs.

## 4. Development & Verification Commands

Run the full unit test suite (Node.js built-in test runner):

```bash
node --test sidecars/stats/test/*.test.mjs
```

On Windows PowerShell:

```powershell
node --test .\sidecars\stats\test\*.test.mjs
```

Check JS syntax of modified `.mjs` / `.js` files:

```bash
node --check sidecars/stats/main.mjs
node --check mcp/server.mjs
```

### Local Development Sync Workflow

Keep this repository as the source of truth outside Antigravity's installed plugins directory (never store `.git` inside `~/.gemini/config/plugins/`).

For local plugin development on Windows, macOS, or Linux, an optional cross-platform sync helper (`scripts/sync.mjs`) is included:

```bash
node scripts/sync.mjs
```

- Runs `node --test` first and aborts on failure (pass `--skip-tests` to bypass, `--dry-run` to preview, or `--target <dir>` for a custom install path).
- Copies only the runtime plugin bundle (`plugin.json`, `mcp_config.json`, `README.md`, `assets/`, `mcp/`, `sidecars/`, `skills/`) into `~/.gemini/config/plugins/agy-request-stats/`, excluding `.git/`, `scripts/`, `AGENTS.md`, and local database files.
- After syncing, toggle **AGY Request Stats** off and back on in Antigravity's Plugins Manager (`customization://agy-request-stats`) to hot-restart the sidecar, then open **Request Stats** (`sidecar://agy-request-stats/stats/`).

## 5. Change Checklist

Before finalizing any change:

1. Run `node --test sidecars/stats/test/*.test.mjs` and ensure 100% pass with 0 failures.
2. Add or update unit tests in `sidecars/stats/test/` for any bug fix or behavioral change (especially SQLite migration/sync, pricing merge, or metric/time-series logic).
3. If changing side-pane API payloads (`sidecars/stats/lib/server.mjs`) or MCP schemas (`mcp/server.mjs`), keep backward compatibility with legacy parameters and update `skills/request-stats/SKILL.md` and `README.md` when user-facing behavior changes.
4. When developing locally against an installed Antigravity instance, run `node scripts/sync.mjs` after tests pass to update the installed runtime bundle.
