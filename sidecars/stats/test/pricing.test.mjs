import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseModelConfigData } from '../lib/collector.mjs';
import { normalizeModelKey, PricingEngine } from '../lib/pricing.mjs';

test('normalizeModelKey strips thinking effort suffixes cleanly', () => {
  assert.equal(normalizeModelKey('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(normalizeModelKey('Gemini Neon (High)'), 'gemini-neon');
  assert.equal(normalizeModelKey('Gemini Helium Medium'), 'gemini-helium');
});

test('all 6 built-in AGY models match verified official API pricing (including 95% cache discount)', () => {
  const pricing = new PricingEngine();
  const table = pricing.getTable();
  assert.equal(table.entries.length, 6);

  const neon = pricing.calculateCallCost({
    modelDisplay: 'Gemini Neon (High)',
    modelRaw: 'gemini-4-neon-high',
    inputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(neon.priced, true);
  assert.equal(neon.source, 'official');
  assert.equal(neon.inputUsd, 3.0);
  assert.equal(neon.cacheReadUsd, 0.15);
  assert.equal(neon.outputUsd, 15.0);
  assert.equal(neon.totalUsd, 18.15);
  assert.equal(neon.cacheSavingsUsd, 2.85);

  const helium = pricing.resolve('Gemini Helium Medium', 'gemini-4-helium-medium');
  assert.equal(helium.inputPer1M, 1.5);
  assert.equal(helium.cacheReadPer1M, 0.075);
  assert.equal(helium.outputPer1M, 7.5);
});

test('non-destructive live AGY model sync adds new unpriced models, archives retired used models, and preserves custom rates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pricing-sync-'));
  try {
    const overridesPath = join(dir, 'pricing-overrides.json');
    const pricing = new PricingEngine({ overridesPath });

    // User customizes Gemini Neon output rate
    pricing.saveOverride('gemini-4-neon', {
      inputPer1M: 3.5,
      cacheReadPer1M: 0.175,
      cacheWritePer1M: 0,
      outputPer1M: 16.0,
    });

    // Simulate GetCascadeModelConfigData from a future AGY update:
    // - Keeps Gemini Neon (High + Medium variants)
    // - Adds brand-new Gemini 5 Nova
    // - Drops Gemini Hydrogen & Claude models
    const liveModels = parseModelConfigData({
      clientModelConfigs: [
        { label: 'Gemini Neon (High)', modelOrAlias: { model: 'MODEL_GEMINI_4_NEON_HIGH' } },
        { label: 'Gemini Neon (Medium)', modelOrAlias: { model: 'MODEL_GEMINI_4_NEON_MEDIUM' } },
        { label: 'Orchestrator (Neon)', modelOrAlias: { model: 'MODEL_ORCHESTRATOR_NEON' } },
        { label: 'Gemini 5 Nova (High)', modelOrAlias: { model: 'MODEL_GEMINI_5_NOVA_HIGH' } },
      ],
    });
    assert.equal(liveModels.length, 2); // Neon merged + Nova; Orchestrator skipped

    // Historical ledger used Gemini Neon and now-retired Gemini Hydrogen (but never Claude)
    const table = pricing.getTable(['Gemini Neon (High)', 'Gemini Hydrogen (Medium)'], liveModels, 1797932000000);
    assert.equal(table.liveSynced, true);
    assert.equal(table.entries.length, 2);

    // 1. User custom rate on Neon was NOT overwritten by sync
    const neonRow = table.entries.find(e => e.id === 'gemini-4-neon');
    assert.equal(neonRow.inputPer1M, 3.5);
    assert.equal(neonRow.outputPer1M, 16.0);
    assert.equal(neonRow.hasOverride, true);

    // 2. Brand-new model appears automatically and is flagged as unpriced
    const novaRow = table.entries.find(e => e.id === 'gemini-5-nova');
    assert.equal(novaRow.source, 'unpriced');
    assert.equal(table.diff.newUnpricedLive.length, 1);
    assert.equal(table.diff.newUnpricedLive[0].id, 'gemini-5-nova');

    // 3. Retired model that WAS used historically is preserved in archivedEntries with official rates
    assert.equal(table.archivedEntries.length, 1);
    assert.equal(table.archivedEntries[0].id, 'gemini-4-hydrogen');
    assert.equal(table.archivedEntries[0].inputPer1M, 1.5);

    // 4. User fills in price for new Gemini 5 Nova -> persists & clears unpriced warning
    pricing.saveOverride('gemini-5-nova', {
      label: 'Gemini 5 Nova',
      patterns: novaRow.patterns,
      inputPer1M: 5.0,
      cacheReadPer1M: 0.25,
      cacheWritePer1M: 0,
      outputPer1M: 25.0,
    });
    const reloaded = new PricingEngine({ overridesPath });
    const table2 = reloaded.getTable(['Gemini Neon (High)', 'Gemini Hydrogen (Medium)'], liveModels, 1797932000000);
    assert.equal(table2.diff.newUnpricedLive.length, 0);
    assert.equal(reloaded.resolve('Gemini 5 Nova (High)').inputPer1M, 5.0);
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp cleanup */ }
  }
});
