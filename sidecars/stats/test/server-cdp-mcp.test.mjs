import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleRpcMessage } from '../../../mcp/server.mjs';
import { CdpCapsuleBridge, isAllowedAppTarget } from '../lib/cdp-bridge.mjs';
import { PricingEngine } from '../lib/pricing.mjs';
import { PanelServer } from '../lib/server.mjs';
import { SettingsStore } from '../lib/settings.mjs';
import { StatsStore } from '../lib/store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HTML_PATH = join(HERE, '..', 'ui', 'index.html');

test('isAllowedAppTarget restricts CDP targets strictly to loopback app pages', () => {
  assert.equal(isAllowedAppTarget({
    type: 'page',
    url: 'http://127.0.0.1:41234/chat',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1',
  }, 9222), true);

  assert.equal(isAllowedAppTarget({
    type: 'iframe',
    url: 'http://127.0.0.1:41234/frame',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/2',
  }, 9222), false);

  assert.equal(isAllowedAppTarget({
    type: 'page',
    url: 'https://example.com/',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/3',
  }, 9222), false);
});

test('CdpCapsuleBridge idles silently when no debug port is active', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cdp-'));
  try {
    const bridge = new CdpCapsuleBridge({
      profileDir: dir,
      env: {},
      includeDefaultPort: false,
      getScriptSource: () => '',
      getInitialState: () => ({}),
      onUiMessage: async () => null,
    });
    await bridge.scan();
    const st = bridge.getStatus();
    assert.equal(st.connected, false);
    assert.equal(st.reason, 'no_debug_port');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PanelServer enforces token auth and serves overview, pricing, settings, export, and MCP queries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-server-'));
  const dbPath = join(dir, 'stats.db');
  const store = new StatsStore(dbPath);
  const pricing = new PricingEngine({ overridesPath: join(dir, 'pricing-overrides.json') });
  const settings = new SettingsStore(join(dir, 'settings.json'));

  const now = Date.now();
  store.upsertConversation({
    cascadeId: 'sess-1', title: 'Live Verification', status: 'idle',
    stepCount: 4, syncedCallOffset: 2, lastModifiedMs: now, lastViewedMs: now, source: 'ls_rpc',
  });
  store.upsertCalls([
    {
      cascadeId: 'sess-1', callIndex: 0, stepIndex: 1, timestampMs: now - 5000,
      modelRaw: 'gemini-4-neon-high', modelDisplay: 'Gemini Neon (High)', isSubagent: false,
      inputTokens: 10_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, outputTokens: 800,
      ttftSec: 1.8, streamSec: 10.0, source: 'ls_rpc',
    },
    {
      cascadeId: 'sess-1', callIndex: 1, stepIndex: 3, timestampMs: now - 1000,
      modelRaw: 'gemini-4-neon-high', modelDisplay: 'Gemini Neon (High)', isSubagent: false,
      inputTokens: 5_000, cacheReadTokens: 45_000, cacheWriteTokens: 0, outputTokens: 1200,
      ttftSec: 1.2, streamSec: 8.0, source: 'ls_rpc',
    },
    {
      cascadeId: 'sess-1', callIndex: 2, stepIndex: 4, timestampMs: now - 500,
      modelRaw: 'gemini-4-neon-high', modelDisplay: 'Gemini Neon (High)', isSubagent: false,
      inputTokens: 1_000, cacheReadTokens: 19_000, cacheWriteTokens: 0, outputTokens: 678,
      ttftSec: 9.17, streamSec: 0.0447, source: 'ls_rpc',
    },
  ]);

  const server = new PanelServer({
    port: 0,
    token: 'secret-test-token',
    htmlPath: HTML_PATH,
    store,
    pricing,
    settings,
  });

  try {
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;

    // Unauthorized without token
    const unauth = await fetch(`${base}/api/overview`);
    assert.equal(unauth.status, 401);

    // Static page served cleanly
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /AGY Request Stats/);

    // Authorized overview returns all 7 metrics for orthogonal conversationScope + range
    const ovRes = await fetch(`${base}/api/overview?conversationScope=current&range=all&sort=speed_desc`, {
      headers: { 'x-sidecar-token': 'secret-test-token' },
    });
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.conversationScope, 'current');
    assert.equal(ov.range, 'all');
    assert.equal(ov.summary.requests.total, 3);
    assert.ok(Math.abs(ov.summary.cache.hitRate - (104000 / 120000)) < 1e-9);
    assert.equal(ov.summary.peakSpeed.tokPerSec, 150);
    assert.ok(ov.summary.cost.totalUsd > 0);
    // Short buffered burst (callIndex 2, 15k raw tok/s) must rank behind valid streaming calls and be flagged
    assert.equal(ov.recentCalls[0].callIndex, 1);
    assert.equal(ov.recentCalls[0].speedFiltered, false);
    assert.equal(ov.recentCalls[2].callIndex, 2);
    assert.equal(ov.recentCalls[2].speedFiltered, true);
    assert.equal(ov.recentCalls[2].speed, null);
    assert.ok(ov.recentCalls[2].rawSpeed > 15000);

    // Orthogonal current conversation + 24h filter and legacy range=session compatibility
    const legacyRes = await fetch(`${base}/api/overview?range=session`, {
      headers: { 'x-sidecar-token': 'secret-test-token' },
    });
    assert.equal(legacyRes.status, 200);
    const legacyOv = await legacyRes.json();
    assert.equal(legacyOv.conversationScope, 'current');
    assert.equal(legacyOv.range, 'all');
    assert.equal(legacyOv.summary.requests.total, 3);

    // Save settings & custom pricing
    const setRes = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'x-sidecar-token': 'secret-test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ minPeakOutputTokens: 80 }),
    });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json()).minPeakOutputTokens, 80);

    // Export CSV
    const csvRes = await fetch(`${base}/api/export?format=csv&range=all&token=secret-test-token`);
    assert.equal(csvRes.status, 200);
    assert.match(await csvRes.text(), /gemini-4-neon-high|Gemini Neon/);

    // Verify read-only MCP JSON-RPC protocol against the same SQLite DB
    const env = { AGY_STATS_DATA_DIR: dir };
    const initResp = handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, env);
    assert.equal(initResp.result.serverInfo.name, 'agy-request-stats');

    const listResp = handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, env);
    assert.equal(listResp.result.tools.length, 3);

    const callResp = handleRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'agy_stats_summary', arguments: { range: 'all' } },
    }, env);
    assert.equal(callResp.result.structuredContent.summary.requests.total, 3);
    assert.equal(callResp.result.structuredContent.summary.peakSpeed.tokPerSec, 150);
  } finally {
    await server.stop();
    store.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp cleanup */ }
  }
});
