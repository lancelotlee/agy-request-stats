#!/usr/bin/env node
// Cross-platform local development sync script for AGY Request Stats.
// Runs unit tests (unless --skip-tests), then mirrors runtime plugin files into
// ~/.gemini/config/plugins/agy-request-stats (or a custom --target path).
// Zero external dependencies; works on Windows, macOS, and Linux.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const PLUGIN_DIR_NAME = 'agy-request-stats';
const RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'assets',
  'mcp',
  'sidecars',
  'skills',
];
const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', '.vscode', '.idea']);
const SKIP_FILE_RE = /\.(?:db|db-wal|db-shm|sqlite|sqlite3|log|tmp)$/i;

function parseArgs(argv) {
  const opts = {
    skipTests: false,
    force: false,
    dryRun: false,
    help: false,
    targetDir: join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--target' && argv[i + 1]) {
      opts.targetDir = resolve(argv[++i]);
    } else if (arg.startsWith('--target=')) {
      opts.targetDir = resolve(arg.slice('--target='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/sync.mjs [options]

Local development helper: runs unit tests and mirrors runtime plugin files into
your local Antigravity plugins directory.

Options:
  --target <dir>   Destination plugin directory (default: ~/.gemini/config/plugins/${PLUGIN_DIR_NAME})
  --skip-tests     Skip running unit tests before syncing
  --dry-run        Show planned changes without writing files
  --force          Allow syncing into a folder whose name is not "${PLUGIN_DIR_NAME}"
  -h, --help       Show this help message`);
}

function runUnitTests() {
  const testDir = join(REPO_ROOT, 'sidecars', 'stats', 'test');
  const testFiles = readdirSync(testDir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => join(testDir, name));
  if (!testFiles.length) {
    throw new Error(`No *.test.mjs files found under ${testDir}`);
  }
  console.log('[sync] Running unit tests...');
  const res = spawnSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Unit tests failed with exit code ${res.status}. Sync aborted.`);
  }
}

function collectRuntimeFiles(relPath, outMap) {
  const abs = join(REPO_ROOT, relPath);
  if (!existsSync(abs)) return;
  const st = statSync(abs);
  if (st.isDirectory()) {
    if (SKIP_DIR_NAMES.has(basename(abs))) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
      if (entry.isFile() && SKIP_FILE_RE.test(entry.name)) continue;
      collectRuntimeFiles(join(relPath, entry.name), outMap);
    }
  } else if (st.isFile() && !SKIP_FILE_RE.test(basename(abs))) {
    outMap.set(relPath, { abs, size: st.size, mtimeMs: st.mtimeMs });
  }
}

function collectExistingFiles(rootDir, relPrefix, outSet) {
  if (!existsSync(rootDir)) return;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = relPrefix ? join(relPrefix, entry.name) : entry.name;
    const abs = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectExistingFiles(abs, rel, outSet);
    } else {
      outSet.add(rel);
    }
  }
}

function pruneEmptyDirs(dir, isRoot = true) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(join(dir, entry.name), false);
    }
  }
  if (!isRoot && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true, force: true });
  }
}

function filesEqual(srcInfo, dstPath) {
  if (!existsSync(dstPath)) return false;
  const dstSt = statSync(dstPath);
  if (!dstSt.isFile() || dstSt.size !== srcInfo.size) return false;
  return readFileSync(srcInfo.abs).equals(readFileSync(dstPath));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const targetDir = resolve(opts.targetDir);
  if (targetDir === REPO_ROOT) {
    throw new Error('Target directory cannot be the repository root itself.');
  }
  if (!opts.force && basename(targetDir) !== PLUGIN_DIR_NAME) {
    throw new Error(
      `Refusing to mirror into "${targetDir}" (expected directory named "${PLUGIN_DIR_NAME}"; pass --force to override).`,
    );
  }

  if (!opts.skipTests) {
    runUnitTests();
  }

  const desired = new Map();
  for (const entry of RUNTIME_ENTRIES) {
    collectRuntimeFiles(entry, desired);
  }

  const existing = new Set();
  collectExistingFiles(targetDir, '', existing);

  let copied = 0;
  let skipped = 0;
  let removed = 0;

  if (!opts.dryRun) {
    mkdirSync(targetDir, { recursive: true });
  }

  for (const [rel, srcInfo] of desired.entries()) {
    const dstPath = join(targetDir, rel);
    if (filesEqual(srcInfo, dstPath)) {
      skipped += 1;
      continue;
    }
    if (opts.dryRun) {
      console.log(`[dry-run] copy   ${rel}`);
    } else {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcInfo.abs, dstPath);
    }
    copied += 1;
  }

  for (const rel of existing) {
    if (desired.has(rel)) continue;
    const dstPath = join(targetDir, rel);
    if (opts.dryRun) {
      console.log(`[dry-run] remove ${rel}`);
    } else {
      rmSync(dstPath, { force: true });
    }
    removed += 1;
  }

  if (!opts.dryRun) {
    pruneEmptyDirs(targetDir, true);
  }

  console.log(
    `[sync] ${opts.dryRun ? 'Dry run complete' : 'Synced'} -> ${targetDir} (${copied} copied, ${skipped} unchanged, ${removed} removed).`,
  );
  if (!opts.dryRun) {
    console.log('[sync] Toggle "AGY Request Stats" off and back on in Antigravity Plugins Manager to reload the sidecar.');
  }
}

try {
  main();
} catch (err) {
  console.error(`[sync] Error: ${err?.message || err}`);
  process.exit(1);
}
