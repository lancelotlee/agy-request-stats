// Zero-dependency read-only MCP stdio server for AGY Request Stats.
// Reads the shared SQLite ledger (PLUGIN_DATA/stats.db) written by the sidecar,
// with an automatic read-only transcript.jsonl fallback if the sidecar has not synced yet.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseTranscriptLines } from '../sidecars/stats/lib/collector.mjs';
import {
  computeByModel,
  computeSummary,
  enrichCallRecord,
  resolveRangeWindow,
} from '../sidecars/stats/lib/metrics.mjs';
import { resolvePaths } from '../sidecars/stats/lib/paths.mjs';
import { PricingEngine } from '../sidecars/stats/lib/pricing.mjs';
import { SettingsStore } from '../sidecars/stats/lib/settings.mjs';
import { StatsStore } from '../sidecars/stats/lib/store.mjs';

const SERVER_INFO = { name: 'agy-request-stats', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

export const TOOLS = [
  {
    name: 'agy_stats_summary',
    description: 'Get Antigravity local model request statistics across all 7 dimensions: request count, tokens, cache hit rate & savings, API-equivalent cost, average TTFT (plus P50/P95), average speed (tok/s), and peak speed (tok/s with peak call trace).',
    inputSchema: {
      type: 'object',
      properties: {
        conversationScope: {
          type: 'string',
          enum: ['current', 'all'],
          description: 'Whether to aggregate only the current conversation (+ its subagents) or all conversations (default: all).',
        },
        range: {
          type: 'string',
          enum: ['session', 'today', '24h', '7d', '30d', '90d', 'all'],
          description: 'Time window to aggregate (default: 24h; legacy "session" maps to conversationScope=current, range=all).',
        },
        scope: {
          type: 'string',
          enum: ['all', 'main', 'subagent'],
          description: 'Filter by main conversation vs subagent calls (default: all).',
        },
        model: {
          type: 'string',
          description: 'Optional model display name or raw ID filter.',
        },
      },
    },
  },
  {
    name: 'agy_stats_by_model',
    description: 'Get per-model Antigravity request breakdown across all 7 dimensions (requests, tokens, cache hit rate, API cost, avg TTFT, avg speed, peak speed).',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['session', 'today', '24h', '7d', '30d', '90d', 'all'],
          description: 'Time window to aggregate (default: 7d).',
        },
        scope: {
          type: 'string',
          enum: ['all', 'main', 'subagent'],
          description: 'Filter by main vs subagent calls (default: all).',
        },
      },
    },
  },
  {
    name: 'agy_stats_recent_calls',
    description: 'Inspect recent or top-speed individual Antigravity model requests.',
    inputSchema: {
      type: 'object',
      properties: {
        range: {
          type: 'string',
          enum: ['session', 'today', '24h', '7d', '30d', 'all'],
          description: 'Time window (default: 24h).',
        },
        sort: {
          type: 'string',
          enum: ['time_desc', 'speed_desc', 'ttft_desc', 'cost_desc', 'tokens_desc'],
          description: 'Sort order (default: time_desc).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Number of records to return (default: 15).',
        },
      },
    },
  },
];

function readTranscriptFallbackCalls(brainDir, { sinceMs = 0, cascadeId = null, model = null } = {}) {
  if (!brainDir || !existsSync(brainDir)) return [];
  const calls = [];
  let dirs = [];
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true }).filter(d => d.isDirectory());
  } catch {
    return [];
  }
  for (const d of dirs) {
    if (cascadeId && d.name !== cascadeId) continue;
    const p = join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(p)) continue;
    try {
      const parsed = parseTranscriptLines(readFileSync(p, 'utf8'), d.name);
      for (const c of parsed.fallbackCalls) {
        if (sinceMs > 0 && c.timestampMs < sinceMs) continue;
        if (model && model !== 'all' && c.modelDisplay !== model && c.modelRaw !== model) continue;
        calls.push(c);
      }
    } catch { /* ignore unreadable transcript */ }
  }
  calls.sort((a, b) => b.timestampMs - a.timestampMs || b.callIndex - a.callIndex);
  return calls;
}

export function executeTool(name, args = {}, env = process.env) {
  const paths = resolvePaths(env);
  const pricing = new PricingEngine({ overridesPath: paths.pricingOverridesPath });
  const settings = new SettingsStore(paths.settingsPath);
  const cfg = settings.value;

  const rawRange = String(args.range || (name === 'agy_stats_by_model' ? '7d' : '24h')).toLowerCase();
  const conversationScope = rawRange === 'session'
    ? 'current'
    : String(args.conversationScope || 'all').toLowerCase() === 'current'
      ? 'current'
      : 'all';
  const range = rawRange === 'session' ? 'all' : rawRange;
  const scope = String(args.scope || 'all').toLowerCase();
  const model = args.model && args.model !== 'all' ? String(args.model) : null;
  const win = resolveRangeWindow(range);

  let calls = [];
  let dataSource = 'sqlite';
  let cdpStatus = null;

  if (existsSync(paths.dbPath)) {
    const store = new StatsStore(paths.dbPath, { readOnly: true });
    try {
      const rawCdp = store.getMeta('cdp_status');
      if (rawCdp) {
        try { cdpStatus = JSON.parse(rawCdp); } catch { /* ignore */ }
      }
      const cascadeId = conversationScope === 'current'
        ? (env.ANTIGRAVITY_CONVERSATION_ID || store.getActiveConversationId())
        : null;
      calls = conversationScope === 'current'
        ? (cascadeId ? store.queryCalls({ cascadeId, includeSubagentsOfCascade: true, sinceMs: win.sinceMs, model, scope }) : [])
        : store.queryCalls({ sinceMs: win.sinceMs, model, scope });
    } finally {
      store.close();
    }
  } else {
    dataSource = 'transcript_fallback';
    const cascadeId = conversationScope === 'current' ? (env.ANTIGRAVITY_CONVERSATION_ID || null) : null;
    calls = readTranscriptFallbackCalls(paths.brainDir, {
      sinceMs: win.sinceMs,
      cascadeId,
      model,
    });
  }

  const metricOpts = {
    filterShortBursts: cfg.filterShortBursts,
    minStreamSec: cfg.minStreamSec,
    minAvgOutputTokens: cfg.minAvgOutputTokens,
    minPeakOutputTokens: cfg.minPeakOutputTokens,
  };

  if (name === 'agy_stats_summary') {
    const summary = computeSummary(calls, pricing, metricOpts);
    return {
      conversationScope,
      range,
      scope,
      model: model || 'all',
      dataSource,
      cdpStatus,
      summary,
      panelLink: '[Request Stats](sidecar://agy-request-stats/stats/)',
    };
  }

  if (name === 'agy_stats_by_model') {
    const rows = computeByModel(calls, pricing, metricOpts);
    return {
      range,
      scope,
      dataSource,
      models: rows,
      panelLink: '[Request Stats](sidecar://agy-request-stats/stats/)',
    };
  }

  if (name === 'agy_stats_recent_calls') {
    const sort = String(args.sort || 'time_desc');
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 15));
    const enriched = calls.map(c => enrichCallRecord(c, pricing, metricOpts));
    if (sort === 'speed_desc') {
      enriched.sort((a, b) => (b.speed ?? -1) - (a.speed ?? -1) || (b.rawSpeed ?? -1) - (a.rawSpeed ?? -1));
    } else if (sort === 'ttft_desc') enriched.sort((a, b) => (b.ttftSec || -1) - (a.ttftSec || -1));
    else if (sort === 'cost_desc') enriched.sort((a, b) => b.costUsd - a.costUsd);
    else if (sort === 'tokens_desc') enriched.sort((a, b) => b.totalTokens - a.totalTokens);
    return {
      range,
      sort,
      dataSource,
      totalMatched: enriched.length,
      calls: enriched.slice(0, limit),
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

export function handleRpcMessage(msg, env = process.env) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Notifications have no id and require no response.
  if (method === 'notifications/initialized' || id === undefined) {
    return null;
  }

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const data = executeTool(toolName, toolArgs, env);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err?.message || 'Internal error' },
    };
  }
}

function runStdio() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const resp = handleRpcMessage(parsed, process.env);
    if (resp) {
      process.stdout.write(JSON.stringify(resp) + '\n');
    }
  });
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('mcp\\server.mjs') || process.argv[1]?.endsWith('mcp/server.mjs')) {
  runStdio();
}
