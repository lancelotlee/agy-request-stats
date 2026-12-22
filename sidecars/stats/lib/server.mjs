// Loopback HTTP server for the Antigravity side-pane dashboard and local API.
// Enforces constant-time token verification when ANTIGRAVITY_SIDECAR_UI_TOKEN is provided.
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  callsToCsv,
  computeByModel,
  computeSummary,
  computeTimeSeries,
  enrichCallRecord,
  resolveRangeWindow,
} from './metrics.mjs';

const MAX_BODY_BYTES = 128 * 1024;

function sameToken(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(res, status, data) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectPromise(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        rejectPromise(err);
      }
    });
    req.on('error', rejectPromise);
  });
}

function readLiveModelsFromStore(store) {
  let liveModels = [];
  try {
    const raw = store.getMeta('live_models');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) liveModels = parsed;
    }
  } catch { /* ignore */ }
  const liveModelsSyncMs = Number(store.getMeta('live_models_sync_ms')) || 0;
  return { liveModels, liveModelsSyncMs };
}

export function buildAnalyticsPayload({ store, pricing, settings, params = {}, cdpStatus = null }) {
  const cfg = settings.value;
  // Backward compatibility: legacy range='session' maps to conversationScope='current', range='all'.
  const rawRange = String(params.range || cfg.defaultRange || 'all').toLowerCase();
  const conversationScope = rawRange === 'session'
    ? 'current'
    : String(params.conversationScope || cfg.defaultConversationScope || 'current').toLowerCase() === 'all'
      ? 'all'
      : 'current';
  const range = rawRange === 'session' ? 'all' : rawRange;
  const scope = String(params.scope || cfg.defaultScope || 'all').toLowerCase();
  const model = params.model && params.model !== 'all' ? String(params.model) : null;
  const metricOptions = {
    filterShortBursts: params.filterShortBursts != null ? params.filterShortBursts !== 'false' && params.filterShortBursts !== false : cfg.filterShortBursts,
    minStreamSec: params.minStreamSec != null ? Number(params.minStreamSec) : cfg.minStreamSec,
    minAvgOutputTokens: params.minAvgOutputTokens != null ? Number(params.minAvgOutputTokens) : cfg.minAvgOutputTokens,
    minPeakOutputTokens: params.minPeakOutputTokens != null ? Number(params.minPeakOutputTokens) : cfg.minPeakOutputTokens,
  };

  const activeConversationId = params.cascadeId || store.getActiveConversationId();
  const win = resolveRangeWindow(range);
  let effectiveConversationScope = conversationScope;
  let effectiveRange = range;
  let bucketMs = win.bucketMs;
  let calls = [];

  if (conversationScope === 'current') {
    calls = activeConversationId
      ? store.queryCalls({
          cascadeId: activeConversationId,
          includeSubagentsOfCascade: true,
          sinceMs: win.sinceMs,
          model,
          scope,
        })
      : [];
    // Compact capsule fallback when current session has no calls yet.
    if (!calls.length && params.fallbackToday === true) {
      const todayWin = resolveRangeWindow('today');
      calls = store.queryCalls({ sinceMs: todayWin.sinceMs, model, scope });
      bucketMs = todayWin.bucketMs;
      effectiveConversationScope = 'all';
      effectiveRange = 'today';
    }
  } else {
    calls = store.queryCalls({ sinceMs: win.sinceMs, model, scope });
  }

  const summary = computeSummary(calls, pricing, metricOptions);
  const byModel = computeByModel(calls, pricing, metricOptions);
  const timeSeries = computeTimeSeries(calls, bucketMs, pricing, {
    ...metricOptions,
    range: effectiveRange,
    granularity: win.granularity,
  });
  const limit = Math.min(200, Math.max(10, Number(params.limit) || 60));
  const sort = String(params.sort || 'time_desc');

  let enriched = calls.map(c => enrichCallRecord(c, pricing, metricOptions));
  if (sort === 'speed_desc') {
    enriched.sort((a, b) => (b.speed ?? -1) - (a.speed ?? -1) || (b.rawSpeed ?? -1) - (a.rawSpeed ?? -1));
  } else if (sort === 'cost_desc') enriched.sort((a, b) => b.costUsd - a.costUsd);
  else if (sort === 'ttft_desc') enriched.sort((a, b) => (b.ttftSec || -1) - (a.ttftSec || -1));
  else if (sort === 'tokens_desc') enriched.sort((a, b) => b.totalTokens - a.totalTokens);

  const recentCalls = enriched.slice(0, limit);
  const distinctModels = store.listDistinctModels();
  const activeConv = activeConversationId ? store.getConversation(activeConversationId) : null;
  const { liveModels, liveModelsSyncMs } = readLiveModelsFromStore(store);

  return {
    conversationScope,
    effectiveConversationScope,
    range,
    effectiveRange,
    scope,
    model: model || 'all',
    activeConversation: activeConv
      ? { id: activeConv.cascade_id, title: activeConv.title, status: activeConv.status }
      : null,
    summary,
    byModel,
    timeSeries,
    recentCalls,
    totalMatchedCalls: calls.length,
    models: distinctModels,
    pricing: pricing.getTable(distinctModels, liveModels, liveModelsSyncMs),
    settings: cfg,
    status: {
      ...store.getStatsOverview(),
      cdp: cdpStatus || { enabled: cfg.capsuleEnabled, connected: false, windows: 0, reason: 'idle' },
    },
  };
}

export class PanelServer {
  constructor({
    port = 0,
    host = '127.0.0.1',
    token = '',
    htmlPath,
    store,
    pricing,
    settings,
    collector,
    getCdpStatus = () => ({ connected: false, windows: 0, reason: 'disabled' }),
    onConfigChanged = () => {},
  }) {
    Object.assign(this, {
      port, host, token, htmlPath, store, pricing, settings, collector, getCdpStatus, onConfigChanged,
    });
    this.server = null;
  }

  isAuthorized(req, url) {
    if (!this.token) return true;
    return (
      sameToken(req.headers['x-sidecar-token'], this.token) ||
      sameToken(url.searchParams.get('token'), this.token)
    );
  }

  start() {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(err => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: err?.message || 'Internal error' });
        } else {
          res.end();
        }
      });
    });

    return new Promise((resolvePromise, rejectPromise) => {
      this.server.once('error', rejectPromise);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', rejectPromise);
        resolvePromise(this.server.address().port);
      });
    });
  }

  async stop() {
    if (!this.server) return;
    await new Promise(resolvePromise => this.server.close(() => resolvePromise()));
    this.server = null;
  }

  async handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = readFileSync(this.htmlPath, 'utf8');
      return send(res, 200, 'text/html; charset=utf-8', html);
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true });
    }

    if (!this.isAuthorized(req, url)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (req.method === 'GET' && url.pathname === '/api/overview') {
      const params = Object.fromEntries(url.searchParams.entries());
      const payload = buildAnalyticsPayload({
        store: this.store,
        pricing: this.pricing,
        settings: this.settings,
        params,
        cdpStatus: this.getCdpStatus(),
      });
      return sendJson(res, 200, payload);
    }

    if (req.method === 'GET' && url.pathname === '/api/pricing') {
      const { liveModels, liveModelsSyncMs } = readLiveModelsFromStore(this.store);
      return sendJson(res, 200, this.pricing.getTable(this.store.listDistinctModels(), liveModels, liveModelsSyncMs));
    }

    if (req.method === 'POST' && url.pathname === '/api/models/refresh') {
      if (this.collector) {
        await this.collector.syncLiveModels({ force: true });
      }
      const { liveModels, liveModelsSyncMs } = readLiveModelsFromStore(this.store);
      return sendJson(res, 200, this.pricing.getTable(this.store.listDistinctModels(), liveModels, liveModelsSyncMs));
    }

    if (req.method === 'POST' && url.pathname === '/api/pricing') {
      const body = await readJsonBody(req);
      if (body.action === 'reset_all') {
        this.pricing.resetAll();
      } else {
        if (!body.modelKey) return sendJson(res, 400, { error: 'modelKey is required' });
        this.pricing.saveOverride(body.modelKey, body.reset ? null : body);
      }
      this.onConfigChanged();
      const { liveModels, liveModelsSyncMs } = readLiveModelsFromStore(this.store);
      return sendJson(res, 200, this.pricing.getTable(this.store.listDistinctModels(), liveModels, liveModelsSyncMs));
    }

    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return sendJson(res, 200, this.settings.value);
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const next = this.settings.update(body);
      this.onConfigChanged();
      return sendJson(res, 200, next);
    }

    if (req.method === 'POST' && url.pathname === '/api/sync') {
      const result = this.collector ? await this.collector.syncNow({ forceFullDiscovery: true }) : { added: 0, mode: 'idle' };
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/export') {
      const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
      const rawRange = String(url.searchParams.get('range') || 'all').toLowerCase();
      const conversationScope = rawRange === 'session'
        ? 'current'
        : String(url.searchParams.get('conversationScope') || 'all').toLowerCase() === 'current'
          ? 'current'
          : 'all';
      const range = rawRange === 'session' ? 'all' : rawRange;
      const scope = String(url.searchParams.get('scope') || 'all').toLowerCase();
      const model = url.searchParams.get('model') || null;
      const win = resolveRangeWindow(range);
      const calls = conversationScope === 'current'
        ? this.store.queryCalls({
            cascadeId: this.store.getActiveConversationId(),
            includeSubagentsOfCascade: true,
            sinceMs: win.sinceMs,
            model,
            scope,
          })
        : this.store.queryCalls({ sinceMs: win.sinceMs, model, scope });

      const cfg = this.settings.value;
      const exportOpts = {
        filterShortBursts: cfg.filterShortBursts,
        minStreamSec: cfg.minStreamSec,
        minAvgOutputTokens: cfg.minAvgOutputTokens,
        minPeakOutputTokens: cfg.minPeakOutputTokens,
      };
      const tag = `${conversationScope}-${range}`;
      if (format === 'json') {
        const rows = calls.map(c => enrichCallRecord(c, this.pricing, exportOpts));
        return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(rows, null, 2), {
          'Content-Disposition': `attachment; filename="agy-request-stats-${tag}.json"`,
        });
      }
      const csv = callsToCsv(calls, this.pricing, exportOpts);
      return send(res, 200, 'text/csv; charset=utf-8', `\uFEFF${csv}`, {
        'Content-Disposition': `attachment; filename="agy-request-stats-${tag}.csv"`,
      });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }
}
