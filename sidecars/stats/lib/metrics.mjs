// Pure 7-dimension aggregation engine for AGY Request Stats:
//   1. Request count (total / main / subagent)
//   2. Tokens (uncached input, cache read, cache write, output, thinking, total)
//   3. Cache hit (cache read tokens, hit rate %, cache savings USD)
//   4. Cost (API-equivalent USD with transparent official/custom/unpriced tracking)
//   5. Average TTFT (mean + P50 + P95)
//   6. Average speed (token-weighted tok/s with short-burst guard)
//   7. Peak speed (max single-call tok/s with traceable peakCall + P95)

export const DEFAULT_METRICS_OPTIONS = {
  minStreamSec: 1.0,
  minAvgOutputTokens: 20,
  minPeakOutputTokens: 50,
  filterShortBursts: true,
};

export function percentile(sortedValues, p) {
  if (!sortedValues.length) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const idx = (sortedValues.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedValues[lo];
  return sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (idx - lo);
}

export function resolveRangeWindow(range = '24h', nowMs = Date.now()) {
  const key = String(range || '24h').toLowerCase();
  if (key === 'all' || key === 'session') return { sinceMs: 0, bucketMs: 86400000, granularity: 'auto' };
  if (key === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    return { sinceMs: start.getTime(), bucketMs: 3600000, granularity: 'hour' };
  }
  if (key === '24h') return { sinceMs: nowMs - 24 * 3600000, bucketMs: 3600000, granularity: 'hour' };
  if (key === '7d') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 6);
    return { sinceMs: start.getTime(), bucketMs: 86400000, granularity: 'day' };
  }
  if (key === '30d') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 29);
    return { sinceMs: start.getTime(), bucketMs: 86400000, granularity: 'day' };
  }
  if (key === '90d') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - 89);
    return { sinceMs: start.getTime(), bucketMs: 86400000, granularity: 'day' };
  }
  return { sinceMs: nowMs - 24 * 3600000, bucketMs: 3600000, granularity: 'hour' };
}

export function computeSummary(calls, pricingEngine, rawOptions = {}) {
  const opts = { ...DEFAULT_METRICS_OPTIONS, ...rawOptions };
  const minStream = opts.filterShortBursts ? Math.max(0.05, Number(opts.minStreamSec) || 1.0) : 0.05;
  const minAvgOut = opts.filterShortBursts ? Math.max(1, Number(opts.minAvgOutputTokens) || 20) : 1;
  const minPeakOut = opts.filterShortBursts ? Math.max(1, Number(opts.minPeakOutputTokens) || 50) : 1;

  let mainRequests = 0;
  let subagentRequests = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;

  let totalUsd = 0;
  let inputUsd = 0;
  let cacheReadUsd = 0;
  let cacheWriteUsd = 0;
  let outputUsd = 0;
  let cacheSavingsUsd = 0;
  let unpricedRequests = 0;
  let estimatedCacheRequests = 0;
  const unpricedModelsSet = new Set();

  const ttftValues = [];
  let speedOutputSum = 0;
  let speedStreamSum = 0;
  const avgSpeedSamples = [];
  const peakSpeedSamples = [];
  let peakCall = null;

  for (const call of calls) {
    if (call.isSubagent) subagentRequests += 1;
    else mainRequests += 1;

    const inTok = Math.max(0, Number(call.inputTokens) || 0);
    const cacheRead = Math.max(0, Number(call.cacheReadTokens) || 0);
    const cacheWrite = Math.max(0, Number(call.cacheWriteTokens) || 0);
    const outTok = Math.max(0, Number(call.outputTokens) || 0);
    const thinkTok = Math.max(0, Number(call.thinkingTokens) || 0);

    inputTokens += inTok;
    cacheReadTokens += cacheRead;
    cacheWriteTokens += cacheWrite;
    outputTokens += outTok;
    thinkingTokens += thinkTok;

    const cost = pricingEngine.calculateCallCost(call);
    if (!cost.priced) {
      unpricedRequests += 1;
      unpricedModelsSet.add(call.modelDisplay || call.modelRaw || 'Unknown');
    } else {
      totalUsd += cost.totalUsd;
      inputUsd += cost.inputUsd;
      cacheReadUsd += cost.cacheReadUsd;
      cacheWriteUsd += cost.cacheWriteUsd;
      outputUsd += cost.outputUsd;
      cacheSavingsUsd += cost.cacheSavingsUsd;
      if (cost.cacheReadEstimated && cacheRead > 0) estimatedCacheRequests += 1;
    }

    if (call.ttftSec != null && Number.isFinite(call.ttftSec) && call.ttftSec > 0) {
      ttftValues.push(call.ttftSec);
    }

    if (call.streamSec != null && Number.isFinite(call.streamSec) && call.streamSec >= minStream && outTok >= minAvgOut) {
      const speed = outTok / call.streamSec;
      speedOutputSum += outTok;
      speedStreamSum += call.streamSec;
      avgSpeedSamples.push(speed);

      if (outTok >= minPeakOut) {
        peakSpeedSamples.push(speed);
        if (!peakCall || speed > peakCall.speed) {
          peakCall = {
            cascadeId: call.cascadeId,
            callIndex: call.callIndex,
            conversationTitle: call.conversationTitle || '',
            modelDisplay: call.modelDisplay || call.modelRaw || 'Unknown',
            timestampMs: call.timestampMs || 0,
            outputTokens: outTok,
            streamSec: call.streamSec,
            ttftSec: call.ttftSec ?? null,
            speed,
          };
        }
      }
    }
  }

  ttftValues.sort((a, b) => a - b);
  peakSpeedSamples.sort((a, b) => a - b);

  const totalInput = inputTokens + cacheReadTokens;
  const totalTokens = totalInput + cacheWriteTokens + outputTokens;
  const cacheHitRate = totalInput > 0 ? cacheReadTokens / totalInput : null;
  const avgTtft = ttftValues.length
    ? ttftValues.reduce((sum, v) => sum + v, 0) / ttftValues.length
    : null;
  const weightedAvgSpeed = speedStreamSum > 0 ? speedOutputSum / speedStreamSum : null;
  const simpleAvgSpeed = avgSpeedSamples.length
    ? avgSpeedSamples.reduce((sum, v) => sum + v, 0) / avgSpeedSamples.length
    : null;

  return {
    requests: {
      total: calls.length,
      main: mainRequests,
      subagent: subagentRequests,
    },
    tokens: {
      input: inputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      output: outputTokens,
      thinking: thinkingTokens,
      totalInput,
      total: totalTokens,
    },
    cache: {
      readTokens: cacheReadTokens,
      hitRate: cacheHitRate,
      savingsUsd: cacheSavingsUsd,
    },
    cost: {
      totalUsd,
      inputUsd,
      cacheReadUsd,
      cacheWriteUsd,
      outputUsd,
      unpricedRequests,
      unpricedModels: [...unpricedModelsSet],
      estimatedCacheRequests,
    },
    ttft: {
      avgSec: avgTtft,
      p50Sec: percentile(ttftValues, 0.5),
      p95Sec: percentile(ttftValues, 0.95),
      sampleCount: ttftValues.length,
    },
    speed: {
      avgTokPerSec: weightedAvgSpeed,
      simpleAvgTokPerSec: simpleAvgSpeed,
      sampleCount: avgSpeedSamples.length,
      totalOutputTokens: speedOutputSum,
      totalStreamSec: speedStreamSum,
    },
    peakSpeed: {
      tokPerSec: peakCall ? peakCall.speed : null,
      p95TokPerSec: percentile(peakSpeedSamples, 0.95),
      sampleCount: peakSpeedSamples.length,
      peakCall,
    },
    filters: {
      filterShortBursts: opts.filterShortBursts,
      minStreamSec: minStream,
      minAvgOutputTokens: minAvgOut,
      minPeakOutputTokens: minPeakOut,
    },
  };
}

export function computeByModel(calls, pricingEngine, options = {}) {
  const groups = new Map();
  for (const call of calls) {
    const key = call.modelDisplay || call.modelRaw || 'Unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(call);
  }

  const rows = [];
  for (const [model, groupCalls] of groups) {
    const summary = computeSummary(groupCalls, pricingEngine, options);
    const sample = groupCalls[0];
    const resolvedPrice = pricingEngine.resolve(sample.modelDisplay, sample.modelRaw);
    rows.push({
      model,
      modelRaw: sample.modelRaw || '',
      pricingSource: resolvedPrice.source,
      pricingId: resolvedPrice.id,
      requests: summary.requests.total,
      mainRequests: summary.requests.main,
      subagentRequests: summary.requests.subagent,
      inputTokens: summary.tokens.input,
      cacheReadTokens: summary.tokens.cacheRead,
      cacheWriteTokens: summary.tokens.cacheWrite,
      outputTokens: summary.tokens.output,
      totalTokens: summary.tokens.total,
      cacheHitRate: summary.cache.hitRate,
      cacheSavingsUsd: summary.cache.savingsUsd,
      costUsd: summary.cost.totalUsd,
      avgTtftSec: summary.ttft.avgSec,
      p50TtftSec: summary.ttft.p50Sec,
      avgSpeed: summary.speed.avgTokPerSec,
      peakSpeed: summary.peakSpeed.tokPerSec,
      peakCall: summary.peakSpeed.peakCall,
    });
  }

  rows.sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
  return rows;
}

function alignLocalBucket(tsMs, granularity) {
  const d = new Date(tsMs);
  if (granularity === 'hour') {
    d.setMinutes(0, 0, 0);
  } else {
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

function stepLocalBucket(tsMs, granularity) {
  const d = new Date(tsMs);
  if (granularity === 'hour') {
    d.setHours(d.getHours() + 1, 0, 0, 0);
  } else {
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
  }
  return d.getTime();
}

export function computeTimeSeries(calls, bucketMs, pricingEngine, options = {}) {
  const opts = { ...DEFAULT_METRICS_OPTIONS, ...options };
  const minStream = opts.filterShortBursts ? Math.max(0.05, Number(opts.minStreamSec) || 1.0) : 0.05;
  const minAvgOut = opts.filterShortBursts ? Math.max(1, Number(opts.minAvgOutputTokens) || 20) : 1;
  const rangeKey = String(opts.range || '').toLowerCase();
  const nowMs = Number(opts.nowMs) || Date.now();

  const validTimestamps = calls.map(c => c.timestampMs).filter(ts => Number.isFinite(ts) && ts > 0);
  let granularity = opts.granularity || (bucketMs <= 3600000 ? 'hour' : 'day');
  if (granularity === 'auto') {
    if (!validTimestamps.length) {
      granularity = 'hour';
    } else {
      const minDay = alignLocalBucket(Math.min(...validTimestamps), 'day');
      const maxDay = alignLocalBucket(Math.max(...validTimestamps), 'day');
      granularity = minDay === maxDay ? 'hour' : 'day';
    }
  }

  const buckets = new Map();
  const makeEmpty = key => ({
    bucketMs: key,
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    ttftSum: 0,
    ttftCount: 0,
    speedOut: 0,
    speedSec: 0,
    byModel: new Map(),
  });

  // Pre-fill continuous local slots so the X-axis matches a clean full timeline (like 00h-23h or 30 daily ticks).
  let startKey = null;
  let endKey = null;
  if (rangeKey === 'today') {
    const start = new Date(nowMs);
    start.setHours(0, 0, 0, 0);
    const end = new Date(nowMs);
    end.setHours(23, 0, 0, 0);
    startKey = start.getTime();
    endKey = end.getTime();
  } else if (rangeKey === '24h') {
    endKey = alignLocalBucket(nowMs, 'hour');
    const start = new Date(endKey);
    start.setHours(start.getHours() - 23);
    startKey = start.getTime();
  } else if (rangeKey === '7d' || rangeKey === '30d' || rangeKey === '90d') {
    const days = rangeKey === '7d' ? 7 : rangeKey === '30d' ? 30 : 90;
    endKey = alignLocalBucket(nowMs, 'day');
    const start = new Date(endKey);
    start.setDate(start.getDate() - (days - 1));
    startKey = start.getTime();
  } else if (validTimestamps.length) {
    if (granularity === 'hour') {
      const baseDay = new Date(Math.max(...validTimestamps));
      baseDay.setHours(0, 0, 0, 0);
      startKey = baseDay.getTime();
      const endDay = new Date(startKey);
      endDay.setHours(23, 0, 0, 0);
      endKey = endDay.getTime();
    } else {
      startKey = alignLocalBucket(Math.min(...validTimestamps), 'day');
      endKey = Math.max(alignLocalBucket(Math.max(...validTimestamps), 'day'), alignLocalBucket(nowMs, 'day'));
    }
  }

  if (startKey != null && endKey != null && endKey >= startKey) {
    let cur = startKey;
    let guard = 0;
    while (cur <= endKey && guard < 120) {
      buckets.set(cur, makeEmpty(cur));
      cur = stepLocalBucket(cur, granularity);
      guard += 1;
    }
  }

  for (const call of calls) {
    if (!call.timestampMs) continue;
    const key = alignLocalBucket(call.timestampMs, granularity);
    if (!buckets.has(key)) buckets.set(key, makeEmpty(key));
    const b = buckets.get(key);
    const inTok = Math.max(0, Number(call.inputTokens) || 0);
    const cacheRead = Math.max(0, Number(call.cacheReadTokens) || 0);
    const outTok = Math.max(0, Number(call.outputTokens) || 0);
    const callCostUsd = pricingEngine.calculateCallCost(call).totalUsd;
    const modelKey = call.modelDisplay || call.modelRaw || 'Unknown';

    b.requests += 1;
    b.inputTokens += inTok;
    b.cacheReadTokens += cacheRead;
    b.outputTokens += outTok;
    b.costUsd += callCostUsd;

    let m = b.byModel.get(modelKey);
    if (!m) {
      m = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
      b.byModel.set(modelKey, m);
    }
    m.requests += 1;
    m.inputTokens += inTok;
    m.cacheReadTokens += cacheRead;
    m.outputTokens += outTok;
    m.costUsd += callCostUsd;

    if (call.ttftSec != null && call.ttftSec > 0) {
      b.ttftSum += call.ttftSec;
      b.ttftCount += 1;
    }
    if (call.streamSec != null && call.streamSec >= minStream && outTok >= minAvgOut) {
      b.speedOut += outTok;
      b.speedSec += call.streamSec;
    }
  }

  return [...buckets.values()]
    .sort((a, b) => a.bucketMs - b.bucketMs)
    .map(b => ({
      bucketMs: b.bucketMs,
      granularity,
      requests: b.requests,
      inputTokens: b.inputTokens,
      cacheReadTokens: b.cacheReadTokens,
      outputTokens: b.outputTokens,
      costUsd: b.costUsd,
      avgTtftSec: b.ttftCount ? b.ttftSum / b.ttftCount : null,
      avgSpeed: b.speedSec > 0 ? b.speedOut / b.speedSec : null,
      byModel: Object.fromEntries(
        [...b.byModel.entries()].map(([model, m]) => [model, {
          requests: m.requests,
          inputTokens: m.inputTokens,
          cacheReadTokens: m.cacheReadTokens,
          outputTokens: m.outputTokens,
          totalTokens: m.inputTokens + m.cacheReadTokens + m.outputTokens,
          costUsd: m.costUsd,
        }]),
      ),
    }));
}

export function enrichCallRecord(call, pricingEngine, rawOptions = {}) {
  const opts = { ...DEFAULT_METRICS_OPTIONS, ...rawOptions };
  const minStream = opts.filterShortBursts ? Math.max(0.05, Number(opts.minStreamSec) || 1.0) : 0.05;
  const minAvgOut = opts.filterShortBursts ? Math.max(1, Number(opts.minAvgOutputTokens) || 20) : 1;
  const cost = pricingEngine.calculateCallCost(call);
  const totalInput = (call.inputTokens || 0) + (call.cacheReadTokens || 0);
  const outTok = Math.max(0, Number(call.outputTokens) || 0);
  const rawSpeed = call.streamSec && call.streamSec > 0 && outTok > 0
    ? outTok / call.streamSec
    : null;
  const speedFiltered = Boolean(
    rawSpeed != null &&
    opts.filterShortBursts &&
    (call.streamSec < minStream || outTok < minAvgOut),
  );
  const speed = speedFiltered ? null : rawSpeed;
  return {
    ...call,
    totalInput,
    totalTokens: totalInput + (call.cacheWriteTokens || 0) + outTok,
    cacheHitRate: totalInput > 0 ? (call.cacheReadTokens || 0) / totalInput : null,
    speed,
    rawSpeed,
    speedFiltered,
    costUsd: cost.totalUsd,
    cacheSavingsUsd: cost.cacheSavingsUsd,
    pricingSource: cost.source,
  };
}

export function callsToCsv(calls, pricingEngine, rawOptions = {}) {
  const header = [
    'timestamp', 'cascade_id', 'call_index', 'conversation_title', 'scope',
    'model', 'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens',
    'cache_hit_rate', 'ttft_sec', 'stream_sec', 'speed_tok_s', 'raw_speed_tok_s', 'speed_filtered', 'cost_usd', 'cache_savings_usd', 'pricing_source', 'data_source',
  ];
  const escape = val => {
    const str = val == null ? '' : String(val);
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const lines = [header.join(',')];
  for (const raw of calls) {
    const c = enrichCallRecord(raw, pricingEngine, rawOptions);
    lines.push([
      c.timestampMs ? new Date(c.timestampMs).toISOString() : '',
      c.cascadeId,
      c.callIndex,
      c.conversationTitle || '',
      c.isSubagent ? 'subagent' : 'main',
      c.modelDisplay || c.modelRaw || '',
      c.inputTokens,
      c.cacheReadTokens,
      c.cacheWriteTokens,
      c.outputTokens,
      c.cacheHitRate == null ? '' : c.cacheHitRate.toFixed(4),
      c.ttftSec == null ? '' : c.ttftSec.toFixed(4),
      c.streamSec == null ? '' : c.streamSec.toFixed(4),
      c.speed == null ? '' : c.speed.toFixed(2),
      c.rawSpeed == null ? '' : c.rawSpeed.toFixed(2),
      c.speedFiltered ? 'true' : 'false',
      c.costUsd.toFixed(6),
      c.cacheSavingsUsd.toFixed(6),
      c.pricingSource,
      c.source || '',
    ].map(escape).join(','));
  }
  return lines.join('\r\n');
}
