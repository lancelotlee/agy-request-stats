// Model API pricing resolver synchronized with Antigravity's live model list
// (GetCascadeModelConfigData) via non-destructive incremental merge:
//   - Active rows come directly from AGY's live model list (falling back to built-in defaults offline)
//   - New AGY models automatically appear and prompt for pricing if not in built-in defaults
//   - Retired AGY models that appear in historical stats.db are preserved in an archived section
//     so historical API cost totals never drop to $0
//   - User custom rate edits are never overwritten by AGY model syncs
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULTS_PATH = join(HERE, 'pricing-defaults.json');

export function normalizeModelKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\((?:low|medium|high|xhigh|extra|thinking|minimal)\)/gi, '')
    .replace(/[-_\s]+(?:low|medium|high|xhigh|extra)$/i, '')
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function sanitizeRate(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function parsePatterns(rawPatterns, fallbackId, fallbackLabel) {
  const list = Array.isArray(rawPatterns)
    ? rawPatterns
    : typeof rawPatterns === 'string'
      ? rawPatterns.split(/[,，]/)
      : [];
  const cleaned = list.map(p => String(p).trim().toLowerCase()).filter(Boolean);
  if (cleaned.length) return [...new Set(cleaned)];
  const auto = [fallbackId, fallbackLabel].map(s => String(s || '').trim().toLowerCase()).filter(Boolean);
  return [...new Set(auto)];
}

function sanitizeEntry(raw, defaultSource = 'custom') {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!id) return null;
  const label = String(raw.label || raw.id || '').trim() || id;
  const entry = {
    id,
    label,
    patterns: parsePatterns(raw.patterns, id, label),
    inputPer1M: sanitizeRate(raw.inputPer1M, 0),
    cacheReadPer1M: sanitizeRate(raw.cacheReadPer1M, 0),
    cacheWritePer1M: sanitizeRate(raw.cacheWritePer1M, 0),
    outputPer1M: sanitizeRate(raw.outputPer1M, 0),
    source: raw.source || defaultSource,
    cacheReadEstimated: Boolean(raw.cacheReadEstimated),
  };
  if (raw.longContextThreshold != null && Number(raw.longContextThreshold) > 0) {
    entry.longContextThreshold = Number(raw.longContextThreshold);
    entry.longInputPer1M = sanitizeRate(raw.longInputPer1M, entry.inputPer1M);
    entry.longCacheReadPer1M = sanitizeRate(raw.longCacheReadPer1M, entry.cacheReadPer1M);
    entry.longOutputPer1M = sanitizeRate(raw.longOutputPer1M, entry.outputPer1M);
  }
  return entry;
}

export class PricingEngine {
  constructor({ defaultsPath = DEFAULTS_PATH, overridesPath = null } = {}) {
    this.defaultsPath = defaultsPath;
    this.overridesPath = overridesPath;
    this.meta = { updatedAt: '', note: '' };
    this.defaults = [];
    this.overrides = {};
    this.reload();
  }

  reload() {
    try {
      const raw = JSON.parse(readFileSync(this.defaultsPath, 'utf8'));
      this.meta = { updatedAt: raw.updatedAt || '', note: raw.note || '' };
      this.defaults = (Array.isArray(raw.models) ? raw.models : [])
        .map(item => sanitizeEntry(item, 'official'))
        .filter(Boolean);
    } catch {
      this.defaults = [];
    }

    this.overrides = {};
    if (this.overridesPath) {
      try {
        const parsed = JSON.parse(readFileSync(this.overridesPath, 'utf8'));
        const map = parsed?.overrides && typeof parsed.overrides === 'object' ? parsed.overrides : parsed;
        if (map && typeof map === 'object') {
          for (const [key, val] of Object.entries(map)) {
            if (key === 'updatedAt' || key === 'deleted' || !val || typeof val !== 'object') continue;
            const clean = sanitizeEntry({ id: key, ...val, source: 'custom', cacheReadEstimated: false }, 'custom');
            if (clean) this.overrides[clean.id] = clean;
          }
        }
      } catch { /* no overrides yet */ }
    }
  }

  persist() {
    if (!this.overridesPath) return;
    mkdirSync(dirname(this.overridesPath), { recursive: true });
    writeFileSync(
      this.overridesPath,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        overrides: this.overrides,
      }, null, 2),
      'utf8',
    );
  }

  getAllCatalogEntries() {
    const entries = [];
    const seen = new Set();
    for (const d of this.defaults) {
      const key = d.id.toLowerCase();
      const ov = this.overrides[key];
      if (ov) {
        entries.push({
          ...d,
          ...ov,
          patterns: [...new Set([...(d.patterns || []), ...(ov.patterns || [])])],
          isBuiltin: true,
          hasOverride: true,
        });
      } else {
        entries.push({ ...d, isBuiltin: true, hasOverride: false });
      }
      seen.add(key);
    }
    for (const [key, ov] of Object.entries(this.overrides)) {
      if (seen.has(key)) continue;
      entries.push({ ...ov, isBuiltin: false, hasOverride: true });
      seen.add(key);
    }
    return entries;
  }

  saveOverride(modelKey, rateSpec) {
    const key = String(modelKey || '').trim().toLowerCase();
    if (!key) throw new Error('Model ID is required');
    if (rateSpec === null) {
      delete this.overrides[key];
    } else {
      const builtin = this.defaults.find(d => d.id.toLowerCase() === key);
      const existingOv = this.overrides[key];
      const mergedPatterns = [
        ...(builtin?.patterns || []),
        ...(existingOv?.patterns || []),
        ...(parsePatterns(rateSpec.patterns, key, rateSpec.label || builtin?.label || modelKey)),
      ];
      const clean = sanitizeEntry({
        id: key,
        label: rateSpec.label || builtin?.label || existingOv?.label || modelKey,
        patterns: [...new Set(mergedPatterns)],
        inputPer1M: rateSpec.inputPer1M,
        cacheReadPer1M: rateSpec.cacheReadPer1M,
        cacheWritePer1M: rateSpec.cacheWritePer1M,
        outputPer1M: rateSpec.outputPer1M,
        longContextThreshold: rateSpec.longContextThreshold ?? builtin?.longContextThreshold,
        longInputPer1M: rateSpec.longInputPer1M ?? builtin?.longInputPer1M,
        longCacheReadPer1M: rateSpec.longCacheReadPer1M ?? builtin?.longCacheReadPer1M,
        longOutputPer1M: rateSpec.longOutputPer1M ?? builtin?.longOutputPer1M,
        source: 'custom',
        cacheReadEstimated: false,
      }, 'custom');
      this.overrides[key] = clean;
    }
    this.persist();
    return this.getTable();
  }

  resetAll() {
    this.overrides = {};
    this.persist();
    return this.getTable();
  }

  resolve(modelDisplay, modelRaw = '') {
    const candidates = [modelDisplay, modelRaw]
      .map(v => String(v || '').trim())
      .filter(Boolean);
    const catalog = this.getAllCatalogEntries();

    const haystack = candidates
      .flatMap(c => [c.toLowerCase(), normalizeModelKey(c)])
      .filter(Boolean);

    // 1. Exact ID match
    for (const entry of catalog) {
      if (haystack.includes(entry.id.toLowerCase())) return entry;
    }

    // 2. Longest pattern match (custom overrides win ties)
    let best = null;
    let bestScore = 0;
    for (const entry of catalog) {
      for (const pat of entry.patterns || []) {
        const normPat = normalizeModelKey(pat);
        const matched = haystack.some(h => h.includes(pat) || (normPat && h.includes(normPat)));
        if (matched) {
          const score = pat.length * 10 + (entry.source === 'custom' ? 1 : 0);
          if (score > bestScore) {
            best = entry;
            bestScore = score;
          }
        }
      }
    }

    if (best) return best;

    return {
      id: normalizeModelKey(candidates[0]) || 'unknown',
      label: candidates[0] || 'Unknown',
      inputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0,
      outputPer1M: 0,
      source: 'unpriced',
      cacheReadEstimated: false,
    };
  }

  calculateCallCost(call) {
    const price = this.resolve(call.modelDisplay, call.modelRaw);
    if (price.source === 'unpriced') {
      return {
        priced: false,
        source: 'unpriced',
        cacheReadEstimated: false,
        pricingId: price.id,
        pricingLabel: price.label,
        totalUsd: 0,
        inputUsd: 0,
        cacheReadUsd: 0,
        cacheWriteUsd: 0,
        outputUsd: 0,
        cacheSavingsUsd: 0,
      };
    }

    const inputTokens = Math.max(0, Number(call.inputTokens) || 0);
    const cacheReadTokens = Math.max(0, Number(call.cacheReadTokens) || 0);
    const cacheWriteTokens = Math.max(0, Number(call.cacheWriteTokens) || 0);
    const outputTokens = Math.max(0, Number(call.outputTokens) || 0);
    const totalInput = inputTokens + cacheReadTokens;

    const isLong = Boolean(price.longContextThreshold && totalInput > price.longContextThreshold);
    const inRate = isLong ? price.longInputPer1M : price.inputPer1M;
    const cacheReadRate = isLong ? price.longCacheReadPer1M : price.cacheReadPer1M;
    const cacheWriteRate = price.cacheWritePer1M || 0;
    const outRate = isLong ? price.longOutputPer1M : price.outputPer1M;

    const inputUsd = (inputTokens * inRate) / 1e6;
    const cacheReadUsd = (cacheReadTokens * cacheReadRate) / 1e6;
    const cacheWriteUsd = (cacheWriteTokens * cacheWriteRate) / 1e6;
    const outputUsd = (outputTokens * outRate) / 1e6;
    const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
    const cacheSavingsUsd = Math.max(0, (cacheReadTokens * (inRate - cacheReadRate)) / 1e6);

    return {
      priced: true,
      source: price.source,
      cacheReadEstimated: Boolean(price.cacheReadEstimated),
      pricingId: price.id,
      pricingLabel: price.label,
      isLongContext: isLong,
      totalUsd,
      inputUsd,
      cacheReadUsd,
      cacheWriteUsd,
      outputUsd,
      cacheSavingsUsd,
    };
  }

  // Non-destructive merge of AGY's live models + historical observed models.
  getTable(observedModels = [], liveModels = [], liveModelsSyncMs = 0) {
    const liveList = Array.isArray(liveModels) ? liveModels : [];
    const activeEntries = [];
    const activeIds = new Set();
    const newUnpricedLive = [];

    if (liveList.length > 0) {
      for (const live of liveList) {
        const probeRaw = Array.isArray(live.rawIds) && live.rawIds.length ? live.rawIds[0] : (live.key || '');
        const resolved = this.resolve(live.label, probeRaw);
        const rowId = resolved.source === 'unpriced' ? (live.key || resolved.id) : resolved.id;
        if (activeIds.has(rowId)) continue;
        activeIds.add(rowId);

        const isBuiltin = this.defaults.some(d => d.id.toLowerCase() === rowId);
        const hasOverride = Boolean(this.overrides[rowId]);
        const patterns = [...new Set([
          ...(resolved.patterns || []),
          live.label?.toLowerCase(),
          live.key?.toLowerCase(),
          ...(live.rawIds || []).map(x => String(x).toLowerCase()),
        ].filter(Boolean))];

        const row = {
          id: rowId,
          label: live.label || resolved.label || rowId,
          patterns,
          inputPer1M: resolved.inputPer1M,
          cacheReadPer1M: resolved.cacheReadPer1M,
          cacheWritePer1M: resolved.cacheWritePer1M || 0,
          outputPer1M: resolved.outputPer1M,
          source: resolved.source,
          isBuiltin,
          hasOverride,
          inLiveAgy: true,
        };
        activeEntries.push(row);
        if (resolved.source === 'unpriced') {
          newUnpricedLive.push({ id: rowId, label: row.label });
        }
      }
    } else {
      // Offline / before first LS sync: show verified built-in AGY defaults + any custom entries.
      for (const entry of this.getAllCatalogEntries()) {
        if (activeIds.has(entry.id)) continue;
        activeIds.add(entry.id);
        activeEntries.push({ ...entry, inLiveAgy: false });
      }
    }

    // Preserve retired models that exist in historical calls so historical cost never drops to $0.
    const archivedEntries = [];
    const archivedIds = new Set();
    const unpricedObserved = [];

    for (const model of observedModels) {
      const resolved = this.resolve(model, model);
      const id = resolved.id;
      if (resolved.source === 'unpriced') {
        if (!newUnpricedLive.some(x => x.id === id)) {
          unpricedObserved.push({ model, normalizedKey: id });
        }
      }
      if (activeIds.has(id) || archivedIds.has(id)) continue;
      archivedIds.add(id);
      archivedEntries.push({
        id,
        label: resolved.label || model,
        patterns: resolved.patterns || [id, String(model).toLowerCase()],
        inputPer1M: resolved.inputPer1M,
        cacheReadPer1M: resolved.cacheReadPer1M,
        cacheWritePer1M: resolved.cacheWritePer1M || 0,
        outputPer1M: resolved.outputPer1M,
        source: resolved.source,
        isBuiltin: this.defaults.some(d => d.id.toLowerCase() === id),
        hasOverride: Boolean(this.overrides[id]),
        inLiveAgy: false,
        archived: true,
      });
    }

    return {
      updatedAt: this.meta.updatedAt,
      note: this.meta.note,
      liveSynced: liveList.length > 0,
      liveModelsSyncMs: Number(liveModelsSyncMs) || 0,
      entries: activeEntries,
      archivedEntries,
      diff: {
        liveModelCount: activeEntries.length,
        archivedCount: archivedEntries.length,
        newUnpricedLive,
      },
      unpricedObserved,
    };
  }
}
