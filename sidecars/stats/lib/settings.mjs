// Persistent plugin settings stored in PLUGIN_DATA/settings.json.
// Allows hot-adapting burst thresholds and composer anchor selectors across future AGY UI updates.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_SETTINGS = {
  defaultConversationScope: 'current',
  defaultRange: 'all',
  defaultScope: 'all',
  filterShortBursts: true,
  minStreamSec: 1.0,
  minAvgOutputTokens: 20,
  minPeakOutputTokens: 50,
  capsuleEnabled: false,
  capsuleFallbackFloat: true,
  capsuleAnchorKeywords: ['Local permissions', '本地权限', 'Permissions'],
  capsuleCustomSelector: '',
};

function sanitizeSettings(raw = {}) {
  const validConvScopes = new Set(['current', 'all']);
  const validRanges = new Set(['today', '24h', '7d', '30d', '90d', 'all']);
  const validScopes = new Set(['all', 'main', 'subagent']);
  const clampNum = (val, min, max, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const keywords = Array.isArray(raw.capsuleAnchorKeywords)
    ? raw.capsuleAnchorKeywords.map(s => String(s).trim()).filter(Boolean).slice(0, 12)
    : DEFAULT_SETTINGS.capsuleAnchorKeywords;

  // Backward compatibility if an older settings.json had defaultRange === 'session'.
  const migratedConvScope = raw.defaultRange === 'session' ? 'current' : raw.defaultConversationScope;
  const migratedRange = raw.defaultRange === 'session' ? 'all' : raw.defaultRange;

  return {
    defaultConversationScope: validConvScopes.has(migratedConvScope) ? migratedConvScope : DEFAULT_SETTINGS.defaultConversationScope,
    defaultRange: validRanges.has(migratedRange) ? migratedRange : DEFAULT_SETTINGS.defaultRange,
    defaultScope: validScopes.has(raw.defaultScope) ? raw.defaultScope : DEFAULT_SETTINGS.defaultScope,
    filterShortBursts: typeof raw.filterShortBursts === 'boolean' ? raw.filterShortBursts : DEFAULT_SETTINGS.filterShortBursts,
    minStreamSec: clampNum(raw.minStreamSec, 0.05, 30, DEFAULT_SETTINGS.minStreamSec),
    minAvgOutputTokens: Math.trunc(clampNum(raw.minAvgOutputTokens, 1, 1000, DEFAULT_SETTINGS.minAvgOutputTokens)),
    minPeakOutputTokens: Math.trunc(clampNum(raw.minPeakOutputTokens, 1, 2000, DEFAULT_SETTINGS.minPeakOutputTokens)),
    capsuleEnabled: typeof raw.capsuleEnabled === 'boolean' ? raw.capsuleEnabled : DEFAULT_SETTINGS.capsuleEnabled,
    capsuleFallbackFloat: typeof raw.capsuleFallbackFloat === 'boolean' ? raw.capsuleFallbackFloat : DEFAULT_SETTINGS.capsuleFallbackFloat,
    capsuleAnchorKeywords: keywords.length ? keywords : DEFAULT_SETTINGS.capsuleAnchorKeywords,
    capsuleCustomSelector: typeof raw.capsuleCustomSelector === 'string' ? raw.capsuleCustomSelector.trim().slice(0, 240) : '',
  };
}

export class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.value = { ...DEFAULT_SETTINGS };
    this.load();
  }

  load() {
    if (!this.filePath) return this.value;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      this.value = sanitizeSettings({ ...DEFAULT_SETTINGS, ...parsed });
    } catch {
      this.value = { ...DEFAULT_SETTINGS };
    }
    return this.value;
  }

  update(patch = {}) {
    this.value = sanitizeSettings({ ...this.value, ...patch });
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(this.value, null, 2), 'utf8');
    }
    return this.value;
  }
}
