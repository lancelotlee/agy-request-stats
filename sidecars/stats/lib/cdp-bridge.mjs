// Zero-patch CDP bridge that mounts the composer footer capsule inside Antigravity's
// main window using an Isolated World + Shadow DOM.
// Requires the user to launch Antigravity with --remote-debugging-port=<port> (e.g. 9222).
// Never modifies app.asar or any installed files; gracefully idles when no debug port exists.
import { readFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import { join } from 'node:path';

const WORLD_NAME = 'agy-request-stats-capsule';
const BINDING_NAME = '__agyRequestStatsSend';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isAllowedAppTarget(target, expectedPort) {
  try {
    if (!target || target.type !== 'page') return false;
    const pageUrl = new URL(target.url);
    const wsUrl = new URL(target.webSocketDebuggerUrl);
    if (!['http:', 'https:'].includes(pageUrl.protocol)) return false;
    if (!LOOPBACK_HOSTS.has(pageUrl.hostname)) return false;
    if (wsUrl.protocol !== 'ws:') return false;
    if (!LOOPBACK_HOSTS.has(wsUrl.hostname)) return false;
    if (expectedPort && Number(wsUrl.port) !== Number(expectedPort)) return false;
    // Skip sidecar/plugin sub-pages if ever exposed as top-level targets.
    if (/\/sidecar\//i.test(pageUrl.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function discoverCandidateCdpPorts(profileDir, env = process.env, { includeDefaultPort = true } = {}) {
  const ports = [];
  const pushPort = val => {
    const p = Number(val);
    if (Number.isInteger(p) && p > 0 && p <= 65535 && !ports.includes(p)) {
      ports.push(p);
    }
  };

  if (env.AGY_STATS_CDP_PORT) pushPort(env.AGY_STATS_CDP_PORT);

  if (profileDir) {
    try {
      const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      pushPort(raw.split(/\r?\n/)[0]?.trim());
    } catch { /* DevToolsActivePort absent */ }
  }

  if (includeDefaultPort) {
    pushPort(9222);
  }
  return ports;
}

function fetchJsonLoopback(port, path, timeoutMs = 2000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpGet({ hostname: '127.0.0.1', port, path, timeout: timeoutMs }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          rejectPromise(new Error(`CDP HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolvePromise(JSON.parse(text));
        } catch {
          rejectPromise(new Error('Invalid CDP JSON'));
        }
      });
    });
    req.on('error', rejectPromise);
    req.on('timeout', () => req.destroy(new Error('CDP request timed out')));
  });
}

const APP_CHECK_EXPR = `Boolean(
  window.__APP_CONFIG__ ||
  document.querySelector('script[src="/main.js"], script[src^="/main.js?"]') ||
  document.querySelector('textarea, [contenteditable="true"]')
)`;

class CdpSession {
  constructor(wsUrl, onBindingCall, onEvent, onClose) {
    this.wsUrl = wsUrl;
    this.onBindingCall = onBindingCall;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.contextId = null;
    this.mounted = false;
    this.mountMode = 'none';
    this.closed = false;
  }

  open(timeoutMs = 5000) {
    return new Promise((resolvePromise, rejectPromise) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        rejectPromise(new Error('CDP WebSocket timeout'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolvePromise(this);
      }, { once: true });

      ws.addEventListener('error', () => {
        clearTimeout(timer);
        rejectPromise(new Error('CDP WebSocket error'));
      }, { once: true });

      ws.addEventListener('close', () => this.dispose());

      ws.addEventListener('message', event => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.id) {
          const item = this.pending.get(msg.id);
          if (!item) return;
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(`${item.method}: ${msg.error.message}`));
          else item.resolve(msg.result || {});
          return;
        }
        if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
          if (this.contextId && msg.params.executionContextId && msg.params.executionContextId !== this.contextId) return;
          try {
            const payload = JSON.parse(msg.params.payload || '{}');
            this.onBindingCall(this, payload);
          } catch { /* ignore malformed UI message */ }
        } else if (msg.method) {
          this.onEvent(this, msg);
        }
      });
    });
  }

  send(method, params = {}, timeoutMs = 8000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP session closed'));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async checkIsAppDocument() {
    const check = await this.send('Runtime.evaluate', { expression: APP_CHECK_EXPR, returnByValue: true });
    return check?.result?.value === true;
  }

  async mount(scriptSource) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');

    const tree = await this.send('Page.getFrameTree');
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new Error('no main frame');

    const world = await this.send('Page.createIsolatedWorld', {
      frameId,
      worldName: WORLD_NAME,
      grantUniveralAccess: false,
    });
    this.contextId = world?.executionContextId || null;
    if (!this.contextId) throw new Error('createIsolatedWorld returned no contextId');

    // Use executionContextName (non-deprecated CDP contract) so bindings work across modern Electron/Chromium.
    await this.send('Runtime.addBinding', { name: BINDING_NAME, executionContextName: WORLD_NAME });
    const evalRes = await this.send('Runtime.evaluate', {
      contextId: this.contextId,
      expression: scriptSource,
      awaitPromise: false,
    }, 15000);
    if (evalRes?.exceptionDetails) {
      throw new Error(`capsule script error: ${evalRes.exceptionDetails.text || 'unknown'}`);
    }
    this.mounted = true;
    return true;
  }

  postToCapsule(message) {
    if (!this.contextId || this.closed) return Promise.resolve();
    const expr = `window.__agyRequestStatsReceive && window.__agyRequestStatsReceive(${JSON.stringify(message)})`;
    return this.send('Runtime.evaluate', { contextId: this.contextId, expression: expr }).catch(() => {});
  }

  async unmount() {
    if (this.contextId && !this.closed) {
      await this.send('Runtime.evaluate', {
        contextId: this.contextId,
        expression: 'window.__agyRequestStatsUnmount && window.__agyRequestStatsUnmount()',
      }).catch(() => {});
    }
    this.dispose();
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.contextId = null;
    this.mounted = false;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('CDP session disposed'));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch { /* ignore */ }
    this.onClose(this);
  }
}

export class CdpCapsuleBridge {
  constructor({
    profileDir,
    env = process.env,
    getScriptSource,
    getInitialState,
    onUiMessage,
    onStatusChange = () => {},
    scanIntervalMs = 3500,
    includeDefaultPort = true,
    log = () => {},
  }) {
    Object.assign(this, {
      profileDir, env, getScriptSource, getInitialState, onUiMessage, onStatusChange, scanIntervalMs, includeDefaultPort, log,
    });
    this.sessions = new Map(); // wsUrl -> CdpSession
    this.timer = null;
    this.busy = false;
    this.enabled = true;
    this.lastPort = null;
    this.reason = 'idle';
    this.lastError = '';
    this.lastStatusJson = '';
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.reason = 'disabled_by_user';
      this.lastError = '';
      this.disconnectAll().finally(() => this.emitStatus());
    } else {
      this.scan().catch(() => {});
    }
  }

  getStatus() {
    const mountModes = [...this.sessions.values()].map(s => s.mountMode).filter(Boolean);
    return {
      enabled: this.enabled,
      connected: this.sessions.size > 0,
      windows: this.sessions.size,
      port: this.lastPort,
      reason: this.sessions.size > 0 ? 'connected' : this.reason,
      mountMode: mountModes[0] || 'none',
      lastError: this.lastError,
      updatedAtMs: Date.now(),
    };
  }

  emitStatus() {
    const st = this.getStatus();
    const key = JSON.stringify({ ...st, updatedAtMs: 0 });
    if (key !== this.lastStatusJson) {
      this.lastStatusJson = key;
      try { this.onStatusChange(st); } catch { /* ignore */ }
    }
  }

  start() {
    if (this.timer) return;
    this.scan().catch(() => {});
    this.timer = setInterval(() => {
      this.scan().catch(() => {});
    }, this.scanIntervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.disconnectAll();
    this.emitStatus();
  }

  async disconnectAll() {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map(s => s.unmount()));
  }

  broadcast(message) {
    for (const session of this.sessions.values()) {
      if (session.mounted) session.postToCapsule(message);
    }
  }

  handleSessionEvent(session, { method, params }) {
    if (
      (method === 'Runtime.executionContextDestroyed' && params?.executionContextId === session.contextId) ||
      method === 'Runtime.executionContextsCleared' ||
      (method === 'Page.frameNavigated' && !params?.frame?.parentId)
    ) {
      session.contextId = null;
      session.mounted = false;
      session.mountMode = 'none';
      // Trigger prompt remount on next tick after navigation/reload.
      setTimeout(() => { this.scan().catch(() => {}); }, 600);
    }
  }

  async findReachableTargets() {
    const ports = await discoverCandidateCdpPorts(this.profileDir, this.env, {
      includeDefaultPort: this.includeDefaultPort,
    });
    if (!ports.length) return { port: null, targets: null, reason: 'no_debug_port' };

    for (const port of ports) {
      try {
        const list = await fetchJsonLoopback(port, '/json/list');
        if (Array.isArray(list)) {
          return { port, targets: list, reason: 'ok' };
        }
      } catch { /* try next candidate port */ }
    }
    return { port: null, targets: null, reason: 'no_debug_port' };
  }

  async scan() {
    if (this.busy) return;
    this.busy = true;
    try {
      if (!this.enabled) {
        this.reason = 'disabled_by_user';
        this.emitStatus();
        return;
      }

      const found = await this.findReachableTargets();
      this.lastPort = found.port;
      if (!found.port || !found.targets) {
        this.reason = found.reason;
        this.lastError = '';
        if (this.sessions.size) await this.disconnectAll();
        this.emitStatus();
        return;
      }

      const validTargets = found.targets.filter(t => isAllowedAppTarget(t, found.port));
      if (!validTargets.length) {
        this.reason = 'no_app_window';
        this.emitStatus();
        return;
      }

      const activeUrls = new Set(validTargets.map(t => t.webSocketDebuggerUrl));
      for (const [wsUrl, session] of this.sessions) {
        if (!activeUrls.has(wsUrl)) {
          this.sessions.delete(wsUrl);
          session.dispose();
        }
      }

      const scriptSource = this.getScriptSource();
      for (const target of validTargets) {
        const wsUrl = target.webSocketDebuggerUrl;
        let session = this.sessions.get(wsUrl);
        try {
          if (!session) {
            session = new CdpSession(
              wsUrl,
              (sess, msg) => this.handleUiMessage(sess, msg),
              (sess, ev) => this.handleSessionEvent(sess, ev),
              sess => {
                if (this.sessions.get(sess.wsUrl) === sess) {
                  this.sessions.delete(sess.wsUrl);
                  this.emitStatus();
                }
              },
            );
            await session.open();
            const isApp = await session.checkIsAppDocument();
            if (!isApp) {
              session.dispose();
              continue;
            }
            this.sessions.set(wsUrl, session);
          }

          if (!session.mounted) {
            await session.mount(scriptSource);
            this.lastError = '';
            const initial = this.getInitialState();
            await session.postToCapsule({ type: 'overview', payload: initial });
            this.log(`mounted composer capsule on ${target.url} (port ${found.port})`);
          }
        } catch (err) {
          this.reason = 'attach_failed';
          this.lastError = err?.message || 'attach failed';
          this.log(`CDP attach failed (${target.url}): ${this.lastError}`);
          if (session && !session.mounted) {
            this.sessions.delete(wsUrl);
            session.dispose();
          }
        }
      }

      this.emitStatus();
    } finally {
      this.busy = false;
    }
  }

  async handleUiMessage(session, msg) {
    if (msg?.type === 'mounted') {
      session.mountMode = msg.mountMode || 'inline';
      this.emitStatus();
      return;
    }
    try {
      const response = await this.onUiMessage(msg);
      if (response) {
        await session.postToCapsule(response);
      }
    } catch (err) {
      await session.postToCapsule({ type: 'error', requestId: msg?.requestId, error: err?.message || 'Request failed' });
    }
  }
}
