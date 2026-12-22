// Local Connect HTTP+JSON client for Antigravity's Language Server.
// Upgrade-resilient discovery order:
//   1. Host-injected ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN (official sidecar contract)
//   2. Live daemon/hub_*.json matched against active language_server PIDs (Antigravity 2.38+)
//   3. Fallback process commandline --csrf_token inspection (older builds)
// The CSRF token stays in memory only and is never written to disk or sent to any UI.
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolvePaths } from './paths.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_SERVICE = '/exa.language_server_pb.LanguageServerService/';

export function postConnect(host, port, csrf, method, body = {}, timeoutMs = 12000, service = DEFAULT_SERVICE) {
  return new Promise((resolvePromise, rejectPromise) => {
    const payload = JSON.stringify(body ?? {});
    const headers = {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (csrf) {
      headers['x-codeium-csrf-token'] = csrf;
      headers['x-antigravity-csrf-token'] = csrf;
    }

    const req = request({
      hostname: host,
      port,
      method: 'POST',
      path: service + method,
      headers,
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          const err = new Error(`${method} returned HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          try {
            const parsed = JSON.parse(text);
            if (typeof parsed.code === 'string') err.code = parsed.code;
            if (typeof parsed.message === 'string') err.detail = parsed.message.slice(0, 400);
          } catch { /* non-JSON error body */ }
          rejectPromise(err);
          return;
        }
        try {
          resolvePromise(text ? JSON.parse(text) : {});
        } catch {
          rejectPromise(new Error(`${method} returned malformed JSON`));
        }
      });
    });

    req.on('error', rejectPromise);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method} timed out`)));
    req.end(payload);
  });
}

export async function discoverFromHub(daemonDir, livePids, transport = postConnect) {
  let files;
  try {
    files = await readdir(daemonDir);
  } catch {
    return null;
  }
  const pidSet = new Set(livePids);
  for (const name of files) {
    if (!/^hub_.*\.json$/.test(name)) continue;
    let hub;
    try {
      hub = JSON.parse(await readFile(join(daemonDir, name), 'utf8'));
    } catch {
      continue;
    }
    const pid = Number(hub?.pid);
    const port = Number(hub?.httpPort);
    const csrf = hub?.csrfToken;
    if (!pidSet.has(pid) || !port || typeof csrf !== 'string' || !csrf) continue;
    try {
      await transport('127.0.0.1', port, csrf, 'GetStatus', {}, 2500);
      return { host: '127.0.0.1', port, csrf };
    } catch { /* stale hub file */ }
  }
  return null;
}

async function discoverLocalServer(env = process.env, transport = postConnect) {
  const platform = process.platform;
  let rows = [];
  if (platform === 'win32') {
    const script = "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 8000, maxBuffer: 1 << 20 },
    );
    rows = stdout.trim()
      ? [JSON.parse(stdout)].flat().map(r => ({ pid: Number(r.ProcessId), command: r.CommandLine || '' }))
      : [];
  } else {
    const { stdout } = await execFileAsync('ps', ['-ww', '-axo', 'pid=,args='], { timeout: 8000, maxBuffer: 1 << 22 });
    rows = stdout
      .split('\n')
      .map(line => line.trim().match(/^(\d+)\s+(.*)$/))
      .filter(Boolean)
      .map(m => ({ pid: Number(m[1]), command: m[2] }))
      .filter(r => /language_server/.test(r.command));
  }

  const standalone = rows.filter(r => /--standalone\b/.test(r.command));
  const candidates = standalone.length ? standalone : rows;
  if (!candidates.length) throw new Error('Antigravity language server is not running');

  const { geminiDir, daemonDir } = resolvePaths(env);
  const daemonDirs = new Set([daemonDir]);
  for (const entry of candidates) {
    const match = entry.command.match(/--app_data_dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/);
    const dir = match?.[1] || match?.[2] || match?.[3];
    if (dir) daemonDirs.add(join(resolve(geminiDir, dir), 'daemon'));
  }

  const pids = candidates.map(r => r.pid);
  for (const dir of daemonDirs) {
    const found = await discoverFromHub(dir, pids, transport);
    if (found) return found;
  }

  // Legacy fallback for older builds that pass --csrf_token on argv.
  const row = candidates.find(r => /--csrf_token(?:=|\s+)/.test(r.command));
  const csrf = row?.command.match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1];
  if (!csrf) throw new Error('Language server endpoint not found');

  const listing = platform === 'win32'
    ? (await execFileAsync('netstat.exe', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 5000, maxBuffer: 1 << 22 })).stdout
    : (await execFileAsync('lsof', ['-nP', '-a', '-p', String(row.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: 5000 })).stdout;

  const ports = platform === 'win32'
    ? [...listing.matchAll(/TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+\S+\s+(\d+)/g)]
        .filter(m => Number(m[2]) === row.pid)
        .map(m => Number(m[1]))
    : [...listing.matchAll(/:(\d+)\s*$/gm)].map(m => Number(m[1]));

  for (const port of new Set(ports)) {
    try {
      await transport('127.0.0.1', port, csrf, 'GetStatus', {}, 2500);
      return { host: '127.0.0.1', port, csrf };
    } catch { /* non-HTTP or wrong port */ }
  }

  throw new Error('Language server HTTP port not found');
}

export function parseAddress(address) {
  const raw = String(address || '').trim().replace(/^https?:\/\//i, '');
  if (!raw) return null;
  const idx = raw.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = raw.slice(0, idx) || '127.0.0.1';
  const port = Number(raw.slice(idx + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export class LanguageServerClient {
  constructor({ env = process.env, discoverFn, transport = postConnect } = {}) {
    this.env = env;
    this.transport = transport;
    this.discoverFn = discoverFn || (() => discoverLocalServer(env, transport));
    this.endpoint = null;
    this.fromHost = false;

    const parsed = parseAddress(env.ANTIGRAVITY_LS_ADDRESS);
    const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
    if (parsed && csrf) {
      this.endpoint = { ...parsed, csrf };
      this.fromHost = true;
    }
  }

  async call(method, body = {}, timeoutMs = 15000, service = DEFAULT_SERVICE) {
    if (!this.endpoint) {
      this.endpoint = await this.discoverFn();
    }
    try {
      return await this.transport(this.endpoint.host, this.endpoint.port, this.endpoint.csrf, method, body, timeoutMs, service);
    } catch (err) {
      if (!this.fromHost && (err.status === 401 || err.status === 403 || err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')) {
        this.endpoint = null;
      }
      throw err;
    }
  }
}
