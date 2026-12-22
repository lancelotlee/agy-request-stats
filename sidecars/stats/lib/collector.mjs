// Upgrade-resilient multi-source collector:
//   Conversation Discovery (merged):
//     1. GetAllCascadeTrajectories (hot in-memory sessions with live step counts & view times)
//     2. product.v1.ConversationService/ListConversations (paginated full local history)
//     3. ~/.gemini/antigravity/brain/<uuid> directory scan (subagents & archived/unloaded chats)
//   Per-Conversation Telemetry:
//     Primary:  GetCascadeTrajectoryGeneratorMetadata (tokens + nanosecond TTFT + streamingDuration)
//     Fallback: brain/<id>/.system_generated/logs/transcript.jsonl (per-conversation resilience fallback)
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const CONVERSATION_SERVICE = '/product.v1.ConversationService/';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseNonNegInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

// Handles protobuf JSON duration ("7.472507200s"), numeric seconds, or { seconds, nanos }.
export function parseDurationSeconds(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'object') {
    const sec = Number(value.seconds || 0);
    const nanos = Number(value.nanos || 0);
    if (Number.isFinite(sec) && Number.isFinite(nanos) && sec >= 0) return sec + nanos / 1e9;
    return null;
  }
  const str = String(value).trim();
  const msMatch = str.match(/^(\d+(?:\.\d+)?)\s*ms$/i);
  if (msMatch) return Number(msMatch[1]) / 1000;
  const num = Number.parseFloat(str);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function parseTimestampMs(value) {
  if (value == null || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0;
    return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  if (typeof value === 'object' && value.seconds != null) {
    const sec = Number(value.seconds);
    const nanos = Number(value.nanos || 0);
    return Number.isFinite(sec) && sec > 0 ? Math.trunc(sec * 1000 + nanos / 1e6) : 0;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const statusOf = raw => (/RUNNING|BUSY|CANCELING/i.test(String(raw || '')) ? 'running' : 'idle');

export function parseTrajectoriesResponse(response) {
  const summaries = response?.trajectorySummaries || response?.trajectory_summaries || {};
  const list = [];
  for (const [id, value] of Object.entries(summaries)) {
    if (!value || typeof value !== 'object') continue;
    const meta = value.trajectoryMetadata || value.trajectory_metadata || {};
    const annotations = value.annotations || {};
    list.push({
      cascadeId: id,
      title: annotations.title || value.summary || '',
      parentId: meta.parentConversationId || meta.parent_conversation_id || null,
      status: statusOf(value.status),
      stepCount: parseNonNegInt(value.stepCount ?? value.step_count),
      lastModifiedMs: parseTimestampMs(value.lastModifiedTime ?? value.last_modified_time),
      lastViewedMs: parseTimestampMs(annotations.lastUserViewTime ?? annotations.last_user_view_time),
      fromTrajectory: true,
    });
  }
  list.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
  return list;
}

export function cleanModelDisplayLabel(label) {
  return String(label || '')
    .trim()
    .replace(/\s*\((?:low|medium|high|xhigh|extra|thinking|minimal)\)\s*$/i, '')
    .replace(/\s+(?:low|medium|high|xhigh|extra)$/i, '')
    .trim();
}

export function normalizeLiveModelId(label, rawId = '') {
  const base = cleanModelDisplayLabel(label || rawId)
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return base || String(rawId || '').trim().toLowerCase();
}

// Parses GetCascadeModelConfigData and merges thinking-level variants (Low/Medium/High/XHigh)
// into one pricing row per base model family while preserving raw IDs for exact matching.
export function parseModelConfigData(response) {
  const configs = Array.isArray(response?.clientModelConfigs) ? response.clientModelConfigs : [];
  const grouped = new Map();
  for (const cfg of configs) {
    const rawId = String(cfg?.modelOrAlias?.model || cfg?.model || '').trim();
    const rawLabel = String(cfg?.label || rawId).trim();
    if (!rawId && !rawLabel) continue;
    // Skip composite Orchestrator presets whose underlying calls are already billed under their concrete planner/executor models.
    if (/^orchestrator\b/i.test(rawLabel)) continue;

    const baseLabel = cleanModelDisplayLabel(rawLabel) || rawLabel;
    const groupKey = normalizeLiveModelId(baseLabel, rawId);
    if (!groupKey) continue;

    if (!grouped.has(groupKey)) {
      grouped.set(groupKey, {
        key: groupKey,
        label: baseLabel,
        rawIds: [],
        labels: [],
      });
    }
    const item = grouped.get(groupKey);
    if (rawId && !item.rawIds.includes(rawId)) item.rawIds.push(rawId);
    if (rawLabel && !item.labels.includes(rawLabel)) item.labels.push(rawLabel);
  }
  return [...grouped.values()];
}

export function parseListConversationsResponse(response) {
  const rows = Array.isArray(response?.conversations) ? response.conversations : [];
  const list = [];
  for (const item of rows) {
    if (!item?.id) continue;
    const meta = item.metadata || {};
    const ann = item.annotations || {};
    const st = item.state || {};
    list.push({
      cascadeId: String(item.id),
      title: ann.title || st.summary || '',
      parentId: meta.parentConversationId || null,
      status: statusOf(st.runState),
      stepCount: 0,
      lastModifiedMs: parseTimestampMs(st.updateTime || meta.createTime),
      lastViewedMs: 0,
      fromTrajectory: false,
    });
  }
  return { list, nextPageToken: response?.nextPageToken || '' };
}

// Defensive parser tolerating camelCase / snake_case / future field nesting changes.
export function parseGeneratorEntry(entry, callIndex, context = {}) {
  const chat = entry?.chatModel || entry?.chat_model || null;
  if (!chat || typeof chat !== 'object') return null;

  const usage = chat.usage || chat.tokenUsage || chat.token_usage || {};
  const start = chat.chatStartMetadata || chat.chat_start_metadata || {};
  const windowMeta = start.contextWindowMetadata || start.context_window_metadata || {};
  const stepIndices = Array.isArray(entry.stepIndices || entry.step_indices)
    ? (entry.stepIndices || entry.step_indices).map(Number).filter(Number.isFinite)
    : [];
  const startStep = start.startStepIndex ?? start.start_step_index;
  const stepIndex = stepIndices.length
    ? stepIndices[0]
    : (startStep != null && Number.isFinite(Number(startStep)) ? Number(startStep) : null);

  const modelDisplay = String(
    chat.modelDisplayName || chat.model_display_name || chat.modelName || chat.model_name || chat.model || '',
  ).trim();
  const modelRaw = String(
    chat.model || chat.modelId || chat.model_id || chat.modelName || chat.model_name || modelDisplay,
  ).trim();

  const inputTokens = parseNonNegInt(
    usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens,
  );
  const cacheReadTokens = parseNonNegInt(
    usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cacheReadInputTokens ?? usage.cachedContentTokenCount,
  );
  const cacheWriteTokens = parseNonNegInt(
    usage.cacheCreationTokens ?? usage.cache_creation_tokens ?? usage.cacheCreationInputTokens ?? usage.cacheWriteTokens ?? usage.cache_write_tokens,
  );
  const outputTokens = parseNonNegInt(
    usage.outputTokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? usage.completionTokens,
  );
  const thinkingTokens = parseNonNegInt(
    usage.thinkingOutputTokens ?? usage.thinking_output_tokens ?? usage.thinkingTokens ?? usage.thinking_tokens ?? usage.thoughtsTokenCount ?? usage.reasoningTokens ?? usage.reasoning_tokens,
  );

  if (!modelDisplay && !modelRaw && inputTokens === 0 && cacheReadTokens === 0 && outputTokens === 0) {
    return null;
  }

  const ttftSec = parseDurationSeconds(
    chat.timeToFirstToken ?? chat.time_to_first_token ?? chat.ttft,
  );
  const streamSec = parseDurationSeconds(
    chat.streamingDuration ?? chat.streaming_duration ?? chat.generationDuration ?? chat.generation_duration,
  );

  const stepTsMap = context.stepTimestamps;
  const directTs =
    parseTimestampMs(chat.createdAt ?? chat.created_at ?? chat.startTime ?? chat.start_time) ||
    parseTimestampMs(start.createdAt ?? start.created_at ?? start.timestamp) ||
    parseTimestampMs(entry.createdAt ?? entry.created_at ?? entry.timestamp);
  const transcriptTs = stepIndex != null && stepTsMap?.get(stepIndex)
    ? stepTsMap.get(stepIndex)
    : (stepIndices.length && stepTsMap ? stepIndices.map(i => stepTsMap.get(i)).find(Boolean) || 0 : 0);
  const timestampMs = directTs || transcriptTs || context.fallbackTimestampMs || Date.now();

  return {
    cascadeId: context.cascadeId || '',
    callIndex,
    stepIndex,
    timestampMs,
    modelRaw: modelRaw || modelDisplay || 'unknown',
    modelDisplay: modelDisplay || modelRaw || 'Unknown',
    isSubagent: Boolean(context.isSubagent),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingTokens,
    ttftSec,
    streamSec,
    contextUsed: parseNonNegInt(windowMeta.estimatedTokensUsed ?? windowMeta.estimated_tokens_used) || null,
    contextMax: parseNonNegInt(windowMeta.maxContextTokens ?? windowMeta.max_context_tokens) || null,
    source: 'ls_rpc',
  };
}

export function parseTranscriptLines(text, cascadeId) {
  const stepTimestamps = new Map();
  const fallbackCalls = [];
  let plannerIdx = 0;

  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ts = parseTimestampMs(obj.created_at ?? obj.createdAt);
    const stepIdx = Number.isFinite(Number(obj.step_index)) ? Number(obj.step_index) : null;
    if (stepIdx != null && ts > 0) {
      stepTimestamps.set(stepIdx, ts);
    }
    if (obj.type === 'PLANNER_RESPONSE' && obj.source === 'MODEL') {
      const modelRaw = String(obj.model || '').trim();
      fallbackCalls.push({
        cascadeId,
        callIndex: plannerIdx,
        stepIndex: stepIdx,
        timestampMs: ts,
        modelRaw: modelRaw || 'unknown',
        modelDisplay: modelRaw || 'Unknown',
        isSubagent: false,
        inputTokens: parseNonNegInt(obj.input_tokens ?? obj.inputTokens),
        cacheReadTokens: parseNonNegInt(obj.cache_read_tokens ?? obj.cacheReadTokens),
        cacheWriteTokens: parseNonNegInt(obj.cache_creation_tokens ?? obj.cacheWriteTokens),
        outputTokens: parseNonNegInt(obj.output_tokens ?? obj.outputTokens),
        thinkingTokens: parseNonNegInt(obj.thinking_tokens ?? obj.thinkingTokens),
        ttftSec: null,
        streamSec: null,
        contextUsed: null,
        contextMax: null,
        source: 'transcript',
      });
      plannerIdx += 1;
    }
  }
  return { stepTimestamps, fallbackCalls };
}

export class TelemetryCollector {
  constructor({
    ls,
    store,
    brainDir,
    pollIntervalMs = 3000,
    fullDiscoveryIntervalMs = 60000,
    maxConcurrency = 3,
    onUpdate = () => {},
    log = () => {},
  }) {
    this.ls = ls;
    this.store = store;
    this.brainDir = brainDir;
    this.pollIntervalMs = pollIntervalMs;
    this.fullDiscoveryIntervalMs = fullDiscoveryIntervalMs;
    this.maxConcurrency = maxConcurrency;
    this.onUpdate = onUpdate;
    this.log = log;
    this.timer = null;
    this.busy = false;
    this.mode = 'idle';
    this.lastError = '';
    this.lastFullDiscoveryMs = 0;
    this.lastModelSyncMs = 0;
    this.transcriptCache = new Map();
  }

  async syncLiveModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - this.lastModelSyncMs < 10 * 60 * 1000) {
      return null;
    }
    try {
      const resp = await this.ls.call('GetCascadeModelConfigData', {}, 10000);
      const models = parseModelConfigData(resp);
      if (models.length > 0) {
        this.lastModelSyncMs = now;
        this.store.setMeta('live_models', JSON.stringify(models));
        this.store.setMeta('live_models_sync_ms', now);
        return models;
      }
    } catch (err) {
      this.log(`GetCascadeModelConfigData skipped: ${err.message}`);
    }
    return null;
  }

  start() {
    if (this.timer) return;
    this.syncNow({ forceFullDiscovery: true }).catch(err => this.log(`initial sync error: ${err.message}`));
    this.timer = setInterval(() => {
      this.syncNow().catch(err => this.log(`poll sync error: ${err.message}`));
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async readTranscript(cascadeId) {
    if (!this.brainDir) return null;
    const filePath = join(this.brainDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = await stat(filePath);
    } catch {
      return null;
    }
    const cached = this.transcriptCache.get(cascadeId);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached;
    try {
      const text = await readFile(filePath, 'utf8');
      const parsed = parseTranscriptLines(text, cascadeId);
      const entry = { mtimeMs: st.mtimeMs, ...parsed };
      this.transcriptCache.set(cascadeId, entry);
      if (this.transcriptCache.size > 120) {
        this.transcriptCache.delete(this.transcriptCache.keys().next().value);
      }
      return entry;
    } catch {
      return null;
    }
  }

  async listAllHistoricalConversationsRpc() {
    const out = [];
    let pageToken = '';
    for (let page = 0; page < 10; page += 1) {
      const body = { pageSize: 100, includeArchived: true };
      if (pageToken) body.pageToken = pageToken;
      const resp = await this.ls.call('ListConversations', body, 12000, CONVERSATION_SERVICE);
      const { list, nextPageToken } = parseListConversationsResponse(resp);
      out.push(...list);
      if (!nextPageToken) break;
      pageToken = nextPageToken;
    }
    return out;
  }

  async scanBrainConversationIds() {
    if (!this.brainDir) return [];
    let dirs;
    try {
      dirs = await readdir(this.brainDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const found = [];
    for (const dirent of dirs) {
      if (!dirent.isDirectory()) continue;
      if (!UUID_RE.test(dirent.name)) continue;
      let mtimeMs = 0;
      try {
        const st = await stat(join(this.brainDir, dirent.name));
        mtimeMs = Math.trunc(st.mtimeMs);
      } catch { /* ignore */ }
      found.push({
        cascadeId: dirent.name,
        title: '',
        parentId: null,
        status: 'idle',
        stepCount: 0,
        lastModifiedMs: mtimeMs,
        lastViewedMs: 0,
        fromTrajectory: false,
      });
    }
    return found;
  }

  mergeConversations(primary, secondaryList) {
    const map = new Map();
    for (const c of primary) {
      map.set(c.cascadeId, { ...c });
    }
    for (const c of secondaryList) {
      const existing = map.get(c.cascadeId);
      if (!existing) {
        map.set(c.cascadeId, { ...c });
      } else {
        if (!existing.title && c.title) existing.title = c.title;
        if (!existing.parentId && c.parentId) existing.parentId = c.parentId;
        if (c.lastModifiedMs > existing.lastModifiedMs) existing.lastModifiedMs = c.lastModifiedMs;
      }
    }
    return [...map.values()].sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);
  }

  async syncSingleTranscriptFallback(conv) {
    const tr = await this.readTranscript(conv.cascadeId);
    if (!tr || !tr.fallbackCalls.length) return 0;

    const existing = this.store.getConversation(conv.cascadeId);
    if (existing && existing.source === 'ls_rpc' && existing.synced_call_offset > 0 && existing.last_modified_ms >= tr.mtimeMs) {
      return 0;
    }

    const lastTs = tr.fallbackCalls.at(-1)?.timestampMs || tr.mtimeMs || conv.lastModifiedMs;
    const calls = tr.fallbackCalls.map(c => ({
      ...c,
      isSubagent: Boolean(conv.parentId || existing?.parent_id),
    }));
    this.store.upsertCalls(calls);
    this.store.upsertConversation({
      cascadeId: conv.cascadeId,
      title: conv.title || existing?.title || `Session ${conv.cascadeId.slice(0, 8)}`,
      parentId: conv.parentId || existing?.parent_id || null,
      status: conv.status || 'idle',
      stepCount: Math.max(conv.stepCount || 0, calls.length),
      syncedCallOffset: existing?.source === 'ls_rpc' ? existing.synced_call_offset : 0,
      lastModifiedMs: Math.trunc(lastTs),
      lastViewedMs: Math.max(conv.lastViewedMs || 0, existing?.last_viewed_ms || 0),
      source: existing?.source === 'ls_rpc' && existing.synced_call_offset > 0 ? 'ls_rpc' : 'transcript',
      updatedAtMs: Date.now(),
    });
    return calls.length;
  }

  async syncConversationRpc(conv) {
    const existing = this.store.getConversation(conv.cascadeId);
    const upgradingFromFallback = Boolean(existing && existing.source !== 'ls_rpc');
    let offset = existing && !upgradingFromFallback ? existing.synced_call_offset : 0;

    // Conversation was rewound (only reliable when stepCount comes from live trajectory) or upgrading from fallback.
    const rewound = Boolean(existing && !upgradingFromFallback && conv.fromTrajectory && conv.stepCount < existing.step_count);
    if (upgradingFromFallback || rewound) {
      this.store.deleteConversationCallsFrom(conv.cascadeId, 0);
      offset = 0;
    }

    const needsFetch =
      !existing ||
      upgradingFromFallback ||
      (conv.fromTrajectory && conv.stepCount !== existing.step_count) ||
      conv.lastModifiedMs > existing.last_modified_ms ||
      conv.status === 'running';

    if (!needsFetch) {
      if (conv.lastViewedMs > (existing.last_viewed_ms || 0) || (conv.title && conv.title !== existing.title) || conv.status !== existing.status) {
        this.store.upsertConversation({
          ...conv,
          stepCount: conv.fromTrajectory ? conv.stepCount : existing.step_count,
          syncedCallOffset: offset,
          source: existing.source,
          updatedAtMs: Date.now(),
        });
      }
      return 0;
    }

    let list = [];
    let rpcFailed = false;
    try {
      const resp = await this.ls.call(
        'GetCascadeTrajectoryGeneratorMetadata',
        { cascadeId: conv.cascadeId, generatorMetadataOffset: offset },
        20000,
      );
      list = Array.isArray(resp?.generatorMetadata || resp?.generator_metadata)
        ? (resp.generatorMetadata || resp.generator_metadata)
        : [];
    } catch (err) {
      rpcFailed = true;
      this.log(`generator metadata rpc failed for ${conv.cascadeId.slice(0, 8)}: ${err.message}`);
    }

    // If RPC returned nothing (e.g. unloaded historical chat) or failed, fall back to transcript.jsonl for this chat.
    if ((rpcFailed || (list.length === 0 && offset === 0))) {
      const fallbackAdded = await this.syncSingleTranscriptFallback(conv);
      if (fallbackAdded > 0) return fallbackAdded;
      if (rpcFailed) return 0;
    }

    let stepTimestamps = null;
    if (list.length > 0) {
      const tr = await this.readTranscript(conv.cascadeId);
      stepTimestamps = tr?.stepTimestamps || null;
    }

    const parsedCalls = [];
    for (let i = 0; i < list.length; i += 1) {
      const parsed = parseGeneratorEntry(list[i], offset + i, {
        cascadeId: conv.cascadeId,
        isSubagent: Boolean(conv.parentId),
        stepTimestamps,
        fallbackTimestampMs: conv.lastModifiedMs || Date.now(),
      });
      if (parsed) parsedCalls.push(parsed);
    }

    if (parsedCalls.length > 0) {
      this.store.upsertCalls(parsedCalls);
    }

    this.store.upsertConversation({
      ...conv,
      title: conv.title || existing?.title || `Session ${conv.cascadeId.slice(0, 8)}`,
      stepCount: conv.fromTrajectory ? conv.stepCount : Math.max(existing?.step_count || 0, offset + list.length),
      syncedCallOffset: offset + list.length,
      source: 'ls_rpc',
      updatedAtMs: Date.now(),
    });

    return parsedCalls.length;
  }

  async syncFromTranscriptFallback() {
    const brainConvs = await this.scanBrainConversationIds();
    let written = 0;
    for (const conv of brainConvs) {
      written += await this.syncSingleTranscriptFallback(conv);
    }
    return written;
  }

  async syncNow({ forceFullDiscovery = false } = {}) {
    if (this.busy) return { skipped: true };
    this.busy = true;
    let added = 0;
    try {
      const trajResp = await this.ls.call('GetAllCascadeTrajectories', {}, 15000);
      const hotConvs = parseTrajectoriesResponse(trajResp);

      let conversations = hotConvs;
      const now = Date.now();
      const shouldDiscoverAll = forceFullDiscovery || (now - this.lastFullDiscoveryMs >= this.fullDiscoveryIntervalMs);

      if (shouldDiscoverAll) {
        this.lastFullDiscoveryMs = now;
        await this.syncLiveModels({ force: forceFullDiscovery });
        const extra = [];
        try {
          extra.push(...await this.listAllHistoricalConversationsRpc());
        } catch (err) {
          this.log(`ListConversations skipped: ${err.message}`);
        }
        try {
          extra.push(...await this.scanBrainConversationIds());
        } catch { /* ignore */ }
        conversations = this.mergeConversations(hotConvs, extra);
      }

      let cursor = 0;
      const worker = async () => {
        while (cursor < conversations.length) {
          const conv = conversations[cursor++];
          try {
            added += await this.syncConversationRpc(conv);
          } catch (err) {
            this.log(`sync ${conv.cascadeId.slice(0, 8)} failed: ${err.message}`);
          }
        }
      };
      const workers = Array.from({ length: Math.min(this.maxConcurrency, Math.max(1, conversations.length)) }, worker);
      await Promise.all(workers);

      this.mode = 'ls_rpc';
      this.lastError = '';
      this.store.setMeta('collector_mode', this.mode);
      this.store.setMeta('last_error', '');
      this.store.setMeta('last_sync_ms', Date.now());
      if (shouldDiscoverAll) {
        this.store.setMeta('discovered_conversations', conversations.length);
      }
    } catch (err) {
      this.lastError = err.message || 'Language server unavailable';
      added = await this.syncFromTranscriptFallback();
      this.mode = 'transcript_fallback';
      this.store.setMeta('collector_mode', this.mode);
      this.store.setMeta('last_error', this.lastError);
      this.store.setMeta('last_sync_ms', Date.now());
    } finally {
      this.busy = false;
    }

    if (added > 0) {
      try { this.onUpdate({ added, mode: this.mode }); } catch { /* ignore */ }
    }
    return { added, mode: this.mode, error: this.lastError };
  }
}
