// Cross-version path resolution for AGY Request Stats sidecar and MCP server.
// Keeps plugin installation directory separate from persistent data so Windows
// never locks the plugin folder during upgrades or uninstalls.
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_NAME = 'agy-request-stats';
const HERE = dirname(fileURLToPath(import.meta.url));

export function resolvePaths(env = process.env, platform = process.platform, home = homedir()) {
  const geminiDir = env.GEMINI_HOME
    ? resolve(env.GEMINI_HOME)
    : join(home, '.gemini');

  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR
    ? resolve(env.ANTIGRAVITY_APP_DATA_DIR)
    : join(geminiDir, 'antigravity');

  const pluginRoot = env.AGY_STATS_PLUGIN_ROOT
    ? resolve(env.AGY_STATS_PLUGIN_ROOT)
    : env.PLUGIN_ROOT
      ? resolve(env.PLUGIN_ROOT)
      : resolve(HERE, '..', '..', '..');

  const dataDir = env.AGY_STATS_DATA_DIR
    ? resolve(env.AGY_STATS_DATA_DIR)
    : env.PLUGIN_DATA
      ? resolve(env.PLUGIN_DATA)
      : join(appDataDir, 'plugin_data', PLUGIN_NAME);

  let profileDir;
  if (env.AGY_STATS_PROFILE_DIR) {
    profileDir = resolve(env.AGY_STATS_PROFILE_DIR);
  } else if (platform === 'win32') {
    profileDir = join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity');
  } else if (platform === 'darwin') {
    profileDir = join(home, 'Library', 'Application Support', 'Antigravity');
  } else {
    profileDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity');
  }

  return {
    pluginName: PLUGIN_NAME,
    geminiDir,
    appDataDir,
    brainDir: join(appDataDir, 'brain'),
    daemonDir: join(appDataDir, 'daemon'),
    pluginRoot,
    dataDir,
    profileDir,
    dbPath: join(dataDir, 'stats.db'),
    pricingOverridesPath: join(dataDir, 'pricing-overrides.json'),
    settingsPath: join(dataDir, 'settings.json'),
  };
}
