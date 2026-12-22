// AGY Request Stats Sidecar entrypoint.
// Runs locally with zero external npm dependencies:
//   - Polls Antigravity Language Server incrementally (with transcript.jsonl upgrade fallback)
//   - Stores deduplicated call history in Node.js built-in SQLite (PLUGIN_DATA/stats.db)
//   - Serves the native side-pane dashboard (aux_pane)
//   - Optionally mounts the composer bottom capsule via zero-patch loopback CDP
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpCapsuleBridge } from './lib/cdp-bridge.mjs';
import { TelemetryCollector } from './lib/collector.mjs';
import { LanguageServerClient } from './lib/ls-client.mjs';
import { resolvePaths } from './lib/paths.mjs';
import { PricingEngine } from './lib/pricing.mjs';
import { buildAnalyticsPayload, PanelServer } from './lib/server.mjs';
import { SettingsStore } from './lib/settings.mjs';
import { StatsStore } from './lib/store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(HERE, 'ui', 'index.html');
const CAPSULE_JS_PATH = join(HERE, 'ui', 'capsule.js');

const log = msg => console.log(`[agy-request-stats] ${msg}`);
const paths = resolvePaths(process.env);

// Move CWD out of plugin folder so Windows never holds a directory lock during updates/uninstalls.
try {
  mkdirSync(paths.dataDir, { recursive: true });
  process.chdir(paths.dataDir);
} catch { /* non-fatal */ }

const store = new StatsStore(paths.dbPath);
const pricing = new PricingEngine({ overridesPath: paths.pricingOverridesPath });
const settings = new SettingsStore(paths.settingsPath);
const ls = new LanguageServerClient({ env: process.env });

let cdpBridge = null;
const getCdpStatus = () => (cdpBridge ? cdpBridge.getStatus() : { enabled: false, connected: false, windows: 0, reason: 'idle' });

// Remember each connected capsule's active filter so live pushes match what the user is viewing.
let capsuleFilter = {
  conversationScope: settings.value.defaultConversationScope,
  range: settings.value.defaultRange,
  scope: settings.value.defaultScope,
  model: 'all',
  sort: 'time_desc',
};

function buildCapsulePayload(overrides = {}) {
  const merged = {
    ...capsuleFilter,
    ...overrides,
    fallbackToday: (overrides.conversationScope || capsuleFilter.conversationScope) === 'current' && (overrides.range || capsuleFilter.range) === 'all',
  };
  return buildAnalyticsPayload({
    store,
    pricing,
    settings,
    params: merged,
    cdpStatus: getCdpStatus(),
  });
}

const collector = new TelemetryCollector({
  ls,
  store,
  brainDir: paths.brainDir,
  pollIntervalMs: Number(process.env.AGY_STATS_POLL_MS) || 3000,
  onUpdate: () => {
    cdpBridge?.broadcast({ type: 'overview', payload: buildCapsulePayload() });
  },
  log,
});

const panelPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.AGY_STATS_WEB_PORT) || 0;
const panelToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';

const panelServer = panelPort
  ? new PanelServer({
      port: panelPort,
      token: panelToken,
      htmlPath: UI_HTML_PATH,
      store,
      pricing,
      settings,
      collector,
      getCdpStatus,
      onConfigChanged: () => {
        cdpBridge?.setEnabled(settings.value.capsuleEnabled);
        cdpBridge?.broadcast({ type: 'overview', payload: buildCapsulePayload() });
      },
    })
  : null;

cdpBridge = new CdpCapsuleBridge({
  profileDir: paths.profileDir,
  env: process.env,
  getScriptSource: () => readFileSync(CAPSULE_JS_PATH, 'utf8'),
  getInitialState: () => buildCapsulePayload(),
  onStatusChange: st => {
    try { store.setMeta('cdp_status', JSON.stringify(st)); } catch { /* ignore */ }
  },
  onUiMessage: async msg => {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.type === 'query') {
      capsuleFilter = {
        conversationScope: msg.conversationScope || capsuleFilter.conversationScope,
        range: msg.range || capsuleFilter.range,
        scope: msg.scope || capsuleFilter.scope,
        model: msg.model || 'all',
        sort: msg.sort || capsuleFilter.sort,
      };
      return { type: 'overview', requestId: msg.requestId, payload: buildCapsulePayload(capsuleFilter) };
    }
    if (msg.type === 'sync') {
      await collector.syncNow();
      return { type: 'overview', requestId: msg.requestId, payload: buildCapsulePayload() };
    }
    if (msg.type === 'save_pricing') {
      if (msg.action === 'reset_all') pricing.resetAll();
      else pricing.saveOverride(msg.modelKey, msg.reset ? null : msg.rateSpec);
      const payload = buildCapsulePayload();
      cdpBridge.broadcast({ type: 'overview', payload });
      return { type: 'overview', requestId: msg.requestId, payload };
    }
    if (msg.type === 'save_settings') {
      settings.update(msg.patch || {});
      cdpBridge.setEnabled(settings.value.capsuleEnabled);
      const payload = buildCapsulePayload();
      cdpBridge.broadcast({ type: 'overview', payload });
      return { type: 'overview', requestId: msg.requestId, payload };
    }
    return null;
  },
  log,
});
cdpBridge.setEnabled(settings.value.capsuleEnabled);

async function start() {
  if (panelServer) {
    const boundPort = await panelServer.start();
    log(`side-pane server listening on http://127.0.0.1:${boundPort}`);
  } else {
    log('no ANTIGRAVITY_SIDECAR_WEB_PORT set; running headless collector + CDP bridge');
  }
  collector.start();
  cdpBridge.start();
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutting down (${signal})`);
  collector.stop();
  await cdpBridge?.stop().catch(() => {});
  await panelServer?.stop().catch(() => {});
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start().catch(err => {
  console.error('[agy-request-stats] fatal startup error:', err);
  process.exit(1);
});
