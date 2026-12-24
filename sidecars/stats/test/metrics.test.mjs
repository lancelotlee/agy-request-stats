import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { callsToCsv, computeByModel, computeSummary, computeTimeSeries, enrichCallRecord } from '../lib/metrics.mjs';
import { PricingEngine } from '../lib/pricing.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(HERE, '..', 'ui', 'index.html');

function loadIndexTrendHelpers() {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'index.html should contain an inline script');
  const exposedScript = scriptMatch[1].replace(
    'load().catch(',
    'globalThis.__renderTrendSvg = renderTrendSvg; globalThis.__formatTrendTooltipHtml = formatTrendTooltipHtml; globalThis.__buildTrendModelMeta = buildTrendModelMeta; return; load().catch(',
  );
  const ctx = {
    location: { search: '' },
    URLSearchParams,
    document: { getElementById: () => ({}) },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setInterval: () => 0,
  };
  vm.runInNewContext(exposedScript, ctx);
  assert.equal(typeof ctx.__renderTrendSvg, 'function');
  assert.equal(typeof ctx.__formatTrendTooltipHtml, 'function');
  assert.equal(typeof ctx.__buildTrendModelMeta, 'function');
  return {
    renderTrendSvg: ctx.__renderTrendSvg,
    formatTrendTooltipHtml: ctx.__formatTrendTooltipHtml,
    buildTrendModelMeta: ctx.__buildTrendModelMeta,
  };
}

function loadIndexTrendRenderer() {
  return loadIndexTrendHelpers().renderTrendSvg;
}

test('computeSummary calculates all 7 dimensions accurately and filters short burst spikes', () => {
  const pricing = new PricingEngine();
  const calls = [
    // Normal streaming call #1: 50 tok/s
    {
      cascadeId: 'c1', callIndex: 0, timestampMs: 1700000001000,
      modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
      inputTokens: 10_000, cacheReadTokens: 30_000, cacheWriteTokens: 0, outputTokens: 500,
      ttftSec: 2.0, streamSec: 10.0,
    },
    // Normal streaming call #2: 120 tok/s (peak)
    {
      cascadeId: 'c1', callIndex: 1, timestampMs: 1700000005000,
      modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 1,
      inputTokens: 5_000, cacheReadTokens: 45_000, cacheWriteTokens: 0, outputTokens: 600,
      ttftSec: 1.0, streamSec: 5.0,
    },
    // Short tool-call burst (0.05s -> 1000 tok/s fake spike): must be filtered from avg/peak speed
    {
      cascadeId: 'c1', callIndex: 2, timestampMs: 1700000010000,
      modelDisplay: 'Gemini 4 Hydrogen', modelRaw: 'gemini-4-hydrogen', isSubagent: 0,
      inputTokens: 5_000, cacheReadTokens: 5_000, cacheWriteTokens: 0, outputTokens: 50,
      ttftSec: 0.6, streamSec: 0.05,
    },
  ];

  const s = computeSummary(calls, pricing);

  // 1. Request count
  assert.equal(s.requests.total, 3);
  assert.equal(s.requests.main, 2);
  assert.equal(s.requests.subagent, 1);

  // 2. Tokens
  assert.equal(s.tokens.input, 20_000);
  assert.equal(s.tokens.cacheRead, 80_000);
  assert.equal(s.tokens.totalInput, 100_000);
  assert.equal(s.tokens.output, 1_150);
  assert.equal(s.tokens.total, 101_150);

  // 3. Cache hit rate = 80k / (20k + 80k) = 0.8
  assert.ok(Math.abs(s.cache.hitRate - 0.8) < 1e-9);
  assert.ok(s.cache.savingsUsd > 0);

  // 4. Cost > 0 and all priced
  assert.equal(s.cost.unpricedRequests, 0);
  assert.ok(s.cost.totalUsd > 0);

  // 5. Average TTFT = (2.0 + 1.0 + 0.6) / 3 = 1.2s
  assert.ok(Math.abs(s.ttft.avgSec - 1.2) < 1e-9);
  assert.equal(s.ttft.p50Sec, 1.0);

  // 6. Weighted average speed = (500 + 600) / (10 + 5) = 73.333... tok/s (burst excluded)
  assert.equal(s.speed.sampleCount, 2);
  assert.ok(Math.abs(s.speed.avgTokPerSec - (1100 / 15)) < 1e-9);

  // 7. Peak speed = 120 tok/s, linked to call #1
  assert.equal(s.peakSpeed.tokPerSec, 120);
  assert.equal(s.peakSpeed.peakCall.cascadeId, 'c1');
  assert.equal(s.peakSpeed.peakCall.callIndex, 1);

  const byModel = computeByModel(calls, pricing);
  assert.equal(byModel.length, 2);

  const csv = callsToCsv(calls, pricing);
  assert.match(csv, /^timestamp,cascade_id,/);
  assert.equal(csv.split('\r\n').length, 4);
});

test('computeSummary handles empty calls cleanly without NaN', () => {
  const pricing = new PricingEngine();
  const s = computeSummary([], pricing);
  assert.equal(s.requests.total, 0);
  assert.equal(s.cache.hitRate, null);
  assert.equal(s.ttft.avgSec, null);
  assert.equal(s.speed.avgTokPerSec, null);
  assert.equal(s.peakSpeed.tokPerSec, null);
});

test('computeTimeSeries aligns to local hours/days and backfills continuous timeline', () => {
  const pricing = new PricingEngine();
  const noon = new Date(2026, 11, 22, 12, 30, 0).getTime();
  const call = {
    cascadeId: 'c1', callIndex: 0, timestampMs: noon,
    modelDisplay: 'Gemini Neon', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
    inputTokens: 1000, cacheReadTokens: 4000, cacheWriteTokens: 0, outputTokens: 200,
    ttftSec: 1.5, streamSec: 4.0,
  };

  const todaySeries = computeTimeSeries([call], 3600000, pricing, { range: 'today', granularity: 'hour', nowMs: noon });
  assert.equal(todaySeries.length, 24);
  assert.equal(todaySeries[0].granularity, 'hour');
  assert.equal(new Date(todaySeries[0].bucketMs).getHours(), 0);
  assert.equal(todaySeries[12].requests, 1);

  const weekSeries = computeTimeSeries([call], 86400000, pricing, { range: '7d', granularity: 'day', nowMs: noon });
  assert.equal(weekSeries.length, 7);
  assert.equal(weekSeries[0].granularity, 'day');
  assert.equal(new Date(weekSeries[6].bucketMs).getHours(), 0);
  assert.equal(weekSeries[6].requests, 1);
});

test('24h trend chart marks dates before and after midnight without affecting single-day or daily charts', () => {
  const pricing = new PricingEngine();
  const renderTrendSvg = loadIndexTrendRenderer();

  // Mid-day cross-midnight window: 12/22 11:00 -> 12/23 10:00
  const midDayNow = new Date(2026, 11, 23, 10, 30, 0).getTime();
  const series24h = computeTimeSeries([], 3600000, pricing, { range: '24h', granularity: 'hour', nowMs: midDayNow });
  assert.equal(series24h.length, 24);
  const svg24h = renderTrendSvg(series24h);
  assert.match(svg24h, /class="day-boundary"/);
  assert.match(svg24h, />12\/22<\/text>/);
  assert.match(svg24h, />12\/23<\/text>/);
  assert.match(svg24h, />00h<\/text>/);

  // Edge case: 00:30 (midnight is the last bucket, index 23)
  const justAfterMidnight = new Date(2026, 11, 23, 0, 30, 0).getTime();
  const svgEdgeRight = renderTrendSvg(
    computeTimeSeries([], 3600000, pricing, { range: '24h', granularity: 'hour', nowMs: justAfterMidnight }),
  );
  assert.match(svgEdgeRight, /class="day-boundary"/);
  assert.match(svgEdgeRight, />12\/22<\/text>/);
  assert.match(svgEdgeRight, />12\/23<\/text>/);
  assert.match(svgEdgeRight, />00h<\/text>/);

  // Edge case: 22:30 (midnight is bucket index 1)
  const lateEvening = new Date(2026, 11, 23, 22, 30, 0).getTime();
  const svgEdgeLeft = renderTrendSvg(
    computeTimeSeries([], 3600000, pricing, { range: '24h', granularity: 'hour', nowMs: lateEvening }),
  );
  assert.match(svgEdgeLeft, /class="day-boundary"/);
  assert.match(svgEdgeLeft, />12\/22<\/text>/);
  assert.match(svgEdgeLeft, />12\/23<\/text>/);
  assert.match(svgEdgeLeft, />00h<\/text>/);

  // Same-day hourly window ('today') should not render a midnight date split
  const todaySvg = renderTrendSvg(
    computeTimeSeries([], 3600000, pricing, { range: 'today', granularity: 'hour', nowMs: midDayNow }),
  );
  assert.doesNotMatch(todaySvg, /class="day-boundary"/);

  // Multi-day daily window ('7d') already renders dates on X-axis and should not render midnight split
  const weekSvg = renderTrendSvg(
    computeTimeSeries([], 86400000, pricing, { range: '7d', granularity: 'day', nowMs: midDayNow }),
  );
  assert.doesNotMatch(weekSvg, /class="day-boundary"/);
});

test('trend chart uses vertical tooltip card and full-column hover hit targets instead of native title', () => {
  const pricing = new PricingEngine();
  const { renderTrendSvg, formatTrendTooltipHtml } = loadIndexTrendHelpers();
  const bucketMs = new Date(2026, 11, 23, 11, 0, 0).getTime();
  const series = computeTimeSeries([
    {
      cascadeId: 'c1', callIndex: 0, timestampMs: bucketMs,
      modelDisplay: 'Gemini Neon', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
      inputTokens: 42_800, cacheReadTokens: 1_600_000, cacheWriteTokens: 0, outputTokens: 4_280,
      ttftSec: 1.5, streamSec: 34.5,
    },
  ], 3600000, pricing, { range: 'today', granularity: 'hour', nowMs: bucketMs });

  const svg = renderTrendSvg(series);
  assert.match(svg, /class="trend-wrap"/);
  assert.match(svg, /class="trend-tip"/);
  assert.match(svg, /class="trend-hit"/);
  assert.match(svg, /data-slot-idx="0"/);
  assert.doesNotMatch(svg, /<title>/);

  const hourTipHtml = formatTrendTooltipHtml(series[11], true);
  assert.match(hourTipHtml, /class="trend-tip-title"[^>]*>12\/23 11:00<\/div>/);
  const rows = hourTipHtml.match(/class="trend-tip-row"/g) || [];
  assert.equal(rows.length, 6);
  assert.match(hourTipHtml, /请求[\s\S]*>1</);
  assert.match(hourTipHtml, /未缓存输入[\s\S]*>42\.8k</);
  assert.match(hourTipHtml, /缓存读取[\s\S]*>1\.60M</);
  assert.match(hourTipHtml, /输出 Tokens[\s\S]*>4,280</);
  assert.match(hourTipHtml, /费用 \(API\)[\s\S]*>\$/);
  assert.match(hourTipHtml, /平均速度[\s\S]*tok\/s/);

  const dayTipHtml = formatTrendTooltipHtml(series[11], false);
  assert.match(dayTipHtml, /class="trend-tip-title"[^>]*>12\/23<\/div>/);
});

test('computeTimeSeries aggregates per-model breakdown in each bucket accurately', () => {
  const pricing = new PricingEngine();
  const h11 = new Date(2026, 11, 23, 11, 15, 0).getTime();
  const calls = [
    {
      cascadeId: 'c1', callIndex: 0, timestampMs: h11,
      modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
      inputTokens: 10_000, cacheReadTokens: 100_000, cacheWriteTokens: 0, outputTokens: 1_000,
      ttftSec: 1.2, streamSec: 8.0,
    },
    {
      cascadeId: 'c1', callIndex: 1, timestampMs: h11 + 60_000,
      modelDisplay: 'Claude Opus 5.5', modelRaw: 'claude-opus-5.5', isSubagent: 0,
      inputTokens: 5_000, cacheReadTokens: 40_000, cacheWriteTokens: 0, outputTokens: 500,
      ttftSec: 1.6, streamSec: 5.0,
    },
    {
      cascadeId: 'c1', callIndex: 2, timestampMs: h11 + 120_000,
      modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 1,
      inputTokens: 2_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, outputTokens: 300,
      ttftSec: 0.9, streamSec: 3.0,
    },
  ];

  const series = computeTimeSeries(calls, 3600000, pricing, { range: 'today', granularity: 'hour', nowMs: h11 });
  assert.deepEqual(series[0].byModel, {});

  const bucket = series[11];
  assert.equal(bucket.requests, 3);
  assert.equal(Object.keys(bucket.byModel).length, 2);
  assert.equal(bucket.byModel['Gemini Neon (High)'].requests, 2);
  assert.equal(bucket.byModel['Gemini Neon (High)'].inputTokens, 12_000);
  assert.equal(bucket.byModel['Gemini Neon (High)'].cacheReadTokens, 120_000);
  assert.equal(bucket.byModel['Gemini Neon (High)'].outputTokens, 1_300);
  assert.equal(bucket.byModel['Gemini Neon (High)'].totalTokens, 133_300);
  assert.equal(bucket.byModel['Claude Opus 5.5'].requests, 1);
  assert.equal(bucket.byModel['Claude Opus 5.5'].totalTokens, 45_500);

  const sumReq = Object.values(bucket.byModel).reduce((s, m) => s + m.requests, 0);
  const sumTok = Object.values(bucket.byModel).reduce((s, m) => s + m.totalTokens, 0);
  const sumCost = Object.values(bucket.byModel).reduce((s, m) => s + m.costUsd, 0);
  assert.equal(sumReq, bucket.requests);
  assert.equal(sumTok, bucket.inputTokens + bucket.cacheReadTokens + bucket.outputTokens);
  assert.ok(Math.abs(sumCost - bucket.costUsd) < 1e-12);
});

test('trend chart model mode renders stacked model bars, Top-7 Other grouping, focus rescaling, and Top-5 vertical tooltip', () => {
  const pricing = new PricingEngine();
  const { renderTrendSvg, formatTrendTooltipHtml, buildTrendModelMeta } = loadIndexTrendHelpers();
  const h11 = new Date(2026, 11, 23, 11, 0, 0).getTime();

  // 8 distinct models in one hour to test both Top-7 chart grouping and Top-5 tooltip grouping
  const calls = Array.from({ length: 8 }, (_, idx) => ({
    cascadeId: 'c1',
    callIndex: idx,
    timestampMs: h11 + idx * 1000,
    modelDisplay: `Model-${idx + 1}`,
    modelRaw: `model-${idx + 1}`,
    isSubagent: 0,
    inputTokens: (8 - idx) * 10_000,
    cacheReadTokens: (8 - idx) * 20_000,
    cacheWriteTokens: 0,
    outputTokens: (8 - idx) * 1_000,
    ttftSec: 1.0,
    streamSec: 4.0,
  }));

  const series = computeTimeSeries(calls, 3600000, pricing, { range: 'today', granularity: 'hour', nowMs: h11 });
  const modelMeta = buildTrendModelMeta(series, 'tokens', 7);
  assert.equal(modelMeta.items.length, 8); // Top 7 + __other__
  assert.equal(modelMeta.items[7].id, '__other__');

  const modelSvg = renderTrendSvg(series, {
    groupBy: 'model',
    metric: 'tokens',
    allowModelToggle: true,
    modelMeta,
  });
  assert.match(modelSvg, /data-trend-group="model"/);
  assert.match(modelSvg, /data-focus-model="Model-1"/);
  assert.match(modelSvg, /data-focus-model="__other__"/);
  assert.match(modelSvg, /class="trend-bar"/);

  // Focusing the smallest named model (Model-7: 62k tokens vs 1.116M total) rescales Y-axis downward
  const focusedSvg = renderTrendSvg(series, {
    groupBy: 'model',
    metric: 'tokens',
    focusModel: 'Model-7',
    allowModelToggle: true,
    modelMeta,
  });
  assert.match(focusedSvg, /data-clear-focus="1"/);
  assert.match(focusedSvg, />80k<\/text>/);
  assert.doesNotMatch(focusedSvg, />1\.2M<\/text>/);

  // Tooltip in model mode shows total, Top 5 models + "其他 3 个模型", percentages, and summary footer
  const tipHtml = formatTrendTooltipHtml(series[11], true, {
    groupBy: 'model',
    metric: 'tokens',
    modelMeta,
  });
  assert.match(tipHtml, /总 Tokens/);
  assert.match(tipHtml, /Model-1/);
  assert.match(tipHtml, /Model-5/);
  assert.match(tipHtml, /其他 3 个模型/);
  assert.match(tipHtml, /class="trend-tip-pct">\d+%</);
  assert.match(tipHtml, /费用 \(API\)/);
  assert.match(tipHtml, /平均速度/);

  // Legacy backend fallback: buckets without byModel field still draw bars and show reload hint
  const legacySeries = series.map(({ byModel: _ignored, ...rest }) => rest);
  const legacySvg = renderTrendSvg(legacySeries, {
    groupBy: 'model',
    metric: 'tokens',
    allowModelToggle: true,
  });
  assert.match(legacySvg, /class="trend-bar"/);
  assert.match(legacySvg, /后台服务尚未重载（缺 byModel 字段）/);

  const legacyTipHtml = formatTrendTooltipHtml(legacySeries[11], true, {
    groupBy: 'model',
    metric: 'tokens',
  });
  assert.match(legacyTipHtml, /请求/);
  assert.match(legacyTipHtml, /未缓存输入/);
  assert.match(legacyTipHtml, /缓存读取/);
  assert.match(legacyTipHtml, /输出 Tokens/);
  assert.doesNotMatch(legacyTipHtml, /该时段无请求/);
});

test('enrichCallRecord flags short buffered bursts as speedFiltered while preserving rawSpeed', () => {
  const pricing = new PricingEngine();
  const burstCall = {
    cascadeId: 'c1', callIndex: 41, timestampMs: 1700000001000,
    modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
    inputTokens: 3348, cacheReadTokens: 218800, cacheWriteTokens: 0, outputTokens: 678,
    ttftSec: 9.17, streamSec: 0.0447,
  };
  const normalCall = {
    cascadeId: 'c1', callIndex: 42, timestampMs: 1700000005000,
    modelDisplay: 'Gemini Neon (High)', modelRaw: 'gemini-4-neon-high', isSubagent: 0,
    inputTokens: 1000, cacheReadTokens: 50000, cacheWriteTokens: 0, outputTokens: 600,
    ttftSec: 5.0, streamSec: 3.0,
  };

  const filtered = enrichCallRecord(burstCall, pricing, { filterShortBursts: true, minStreamSec: 1.0, minAvgOutputTokens: 20 });
  assert.equal(filtered.speedFiltered, true);
  assert.equal(filtered.speed, null);
  assert.ok(filtered.rawSpeed > 15000);

  const unfiltered = enrichCallRecord(burstCall, pricing, { filterShortBursts: false });
  assert.equal(unfiltered.speedFiltered, false);
  assert.ok(unfiltered.speed > 15000);

  const normal = enrichCallRecord(normalCall, pricing, { filterShortBursts: true, minStreamSec: 1.0, minAvgOutputTokens: 20 });
  assert.equal(normal.speedFiltered, false);
  assert.equal(normal.speed, 200);
});
