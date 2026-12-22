// Zero-dependency SQLite ledger backed by Node.js built-in node:sqlite (DatabaseSync).
// Uses WAL mode and schema_version migrations so historical records survive future AGY upgrades.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CURRENT_SCHEMA_VERSION = 1;

export class StatsStore {
  constructor(dbPath, { readOnly = false } = {}) {
    this.dbPath = dbPath;
    this.readOnly = readOnly;
    if (!readOnly && dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { readOnly });
    if (!readOnly) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.migrate();
    } else {
      try {
        this.db.exec('PRAGMA busy_timeout = 5000;');
      } catch { /* read-only pragma fallback */ }
    }
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        cascade_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        parent_id TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        step_count INTEGER NOT NULL DEFAULT 0,
        synced_call_offset INTEGER NOT NULL DEFAULT 0,
        last_modified_ms INTEGER NOT NULL DEFAULT 0,
        last_viewed_ms INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'ls_rpc',
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS model_calls (
        cascade_id TEXT NOT NULL,
        call_index INTEGER NOT NULL,
        step_index INTEGER,
        timestamp_ms INTEGER NOT NULL DEFAULT 0,
        model_raw TEXT NOT NULL DEFAULT '',
        model_display TEXT NOT NULL DEFAULT '',
        is_subagent INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thinking_tokens INTEGER NOT NULL DEFAULT 0,
        ttft_sec REAL,
        stream_sec REAL,
        context_used INTEGER,
        context_max INTEGER,
        source TEXT NOT NULL DEFAULT 'ls_rpc',
        PRIMARY KEY (cascade_id, call_index)
      );

      CREATE INDEX IF NOT EXISTS idx_calls_timestamp ON model_calls (timestamp_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_model_ts ON model_calls (model_display, timestamp_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_calls_cascade ON model_calls (cascade_id, call_index);
    `);

    const stmt = this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
    stmt.run('schema_version', String(CURRENT_SCHEMA_VERSION));
  }

  getConversation(cascadeId) {
    return this.db.prepare('SELECT * FROM conversations WHERE cascade_id = ?').get(cascadeId) || null;
  }

  listConversations() {
    return this.db.prepare('SELECT * FROM conversations ORDER BY last_modified_ms DESC').all();
  }

  upsertConversation(conv) {
    const stmt = this.db.prepare(`
      INSERT INTO conversations (
        cascade_id, title, parent_id, status, step_count,
        synced_call_offset, last_modified_ms, last_viewed_ms, source, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cascade_id) DO UPDATE SET
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE conversations.title END,
        parent_id = COALESCE(excluded.parent_id, conversations.parent_id),
        status = excluded.status,
        step_count = excluded.step_count,
        synced_call_offset = excluded.synced_call_offset,
        last_modified_ms = MAX(excluded.last_modified_ms, conversations.last_modified_ms),
        last_viewed_ms = MAX(excluded.last_viewed_ms, conversations.last_viewed_ms),
        source = excluded.source,
        updated_at_ms = excluded.updated_at_ms
    `);
    stmt.run(
      conv.cascadeId,
      conv.title || '',
      conv.parentId || null,
      conv.status || 'idle',
      conv.stepCount || 0,
      conv.syncedCallOffset || 0,
      conv.lastModifiedMs || 0,
      conv.lastViewedMs || 0,
      conv.source || 'ls_rpc',
      conv.updatedAtMs || Date.now(),
    );
  }

  deleteConversationCallsFrom(cascadeId, fromCallIndex) {
    this.db.prepare('DELETE FROM model_calls WHERE cascade_id = ? AND call_index >= ?').run(cascadeId, fromCallIndex);
  }

  upsertCalls(calls) {
    if (!calls.length) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO model_calls (
        cascade_id, call_index, step_index, timestamp_ms,
        model_raw, model_display, is_subagent,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, thinking_tokens,
        ttft_sec, stream_sec, context_used, context_max, source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cascade_id, call_index) DO UPDATE SET
        step_index = COALESCE(excluded.step_index, model_calls.step_index),
        timestamp_ms = CASE WHEN excluded.timestamp_ms > 0 THEN excluded.timestamp_ms ELSE model_calls.timestamp_ms END,
        model_raw = CASE WHEN excluded.model_raw != '' THEN excluded.model_raw ELSE model_calls.model_raw END,
        model_display = CASE WHEN excluded.model_display != '' THEN excluded.model_display ELSE model_calls.model_display END,
        is_subagent = CASE WHEN excluded.is_subagent = 1 THEN 1 ELSE model_calls.is_subagent END,
        input_tokens = CASE WHEN excluded.source = 'ls_rpc' OR model_calls.source != 'ls_rpc' THEN excluded.input_tokens ELSE model_calls.input_tokens END,
        cache_read_tokens = CASE WHEN excluded.source = 'ls_rpc' OR model_calls.source != 'ls_rpc' THEN excluded.cache_read_tokens ELSE model_calls.cache_read_tokens END,
        cache_write_tokens = CASE WHEN excluded.cache_write_tokens > 0 THEN excluded.cache_write_tokens ELSE model_calls.cache_write_tokens END,
        output_tokens = CASE WHEN excluded.source = 'ls_rpc' OR model_calls.source != 'ls_rpc' THEN excluded.output_tokens ELSE model_calls.output_tokens END,
        thinking_tokens = CASE WHEN excluded.thinking_tokens > 0 THEN excluded.thinking_tokens ELSE model_calls.thinking_tokens END,
        ttft_sec = COALESCE(excluded.ttft_sec, model_calls.ttft_sec),
        stream_sec = COALESCE(excluded.stream_sec, model_calls.stream_sec),
        context_used = COALESCE(excluded.context_used, model_calls.context_used),
        context_max = COALESCE(excluded.context_max, model_calls.context_max),
        source = CASE WHEN excluded.source = 'ls_rpc' THEN 'ls_rpc' ELSE model_calls.source END
    `);

    this.db.exec('BEGIN');
    try {
      for (const c of calls) {
        stmt.run(
          c.cascadeId,
          c.callIndex,
          c.stepIndex ?? null,
          c.timestampMs || 0,
          c.modelRaw || '',
          c.modelDisplay || c.modelRaw || 'Unknown',
          c.isSubagent ? 1 : 0,
          c.inputTokens || 0,
          c.cacheReadTokens || 0,
          c.cacheWriteTokens || 0,
          c.outputTokens || 0,
          c.thinkingTokens || 0,
          c.ttftSec ?? null,
          c.streamSec ?? null,
          c.contextUsed ?? null,
          c.contextMax ?? null,
          c.source || 'ls_rpc',
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return calls.length;
  }

  getMeta(key) {
    try {
      const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
      return row ? row.value : null;
    } catch {
      return null;
    }
  }

  setMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value));
  }

  queryCalls({ sinceMs = 0, untilMs = 0, cascadeId = null, includeSubagentsOfCascade = true, model = null, scope = 'all' } = {}) {
    const clauses = [];
    const params = [];

    if (sinceMs > 0) {
      clauses.push('mc.timestamp_ms >= ?');
      params.push(sinceMs);
    }
    if (untilMs > 0) {
      clauses.push('mc.timestamp_ms <= ?');
      params.push(untilMs);
    }
    if (cascadeId) {
      if (includeSubagentsOfCascade) {
        clauses.push('(mc.cascade_id = ? OR c.parent_id = ?)');
        params.push(cascadeId, cascadeId);
      } else {
        clauses.push('mc.cascade_id = ?');
        params.push(cascadeId);
      }
    }
    if (model && model !== 'all') {
      clauses.push('(mc.model_display = ? OR mc.model_raw = ?)');
      params.push(model, model);
    }
    if (scope === 'main') {
      clauses.push('mc.is_subagent = 0');
    } else if (scope === 'subagent') {
      clauses.push('mc.is_subagent = 1');
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT
        mc.cascade_id AS cascadeId,
        mc.call_index AS callIndex,
        mc.step_index AS stepIndex,
        mc.timestamp_ms AS timestampMs,
        mc.model_raw AS modelRaw,
        mc.model_display AS modelDisplay,
        mc.is_subagent AS isSubagent,
        mc.input_tokens AS inputTokens,
        mc.cache_read_tokens AS cacheReadTokens,
        mc.cache_write_tokens AS cacheWriteTokens,
        mc.output_tokens AS outputTokens,
        mc.thinking_tokens AS thinkingTokens,
        mc.ttft_sec AS ttftSec,
        mc.stream_sec AS streamSec,
        mc.context_used AS contextUsed,
        mc.context_max AS contextMax,
        mc.source AS source,
        COALESCE(c.title, '') AS conversationTitle,
        c.parent_id AS parentId
      FROM model_calls mc
      LEFT JOIN conversations c ON c.cascade_id = mc.cascade_id
      ${where}
      ORDER BY mc.timestamp_ms DESC, mc.call_index DESC
    `;
    return this.db.prepare(sql).all(...params);
  }

  getActiveConversationId() {
    const running = this.db.prepare(`
      SELECT cascade_id FROM conversations
      WHERE status = 'running' AND (parent_id IS NULL OR parent_id = '')
      ORDER BY last_modified_ms DESC
      LIMIT 1
    `).get();
    if (running?.cascade_id) return running.cascade_id;

    const viewed = this.db.prepare(`
      SELECT cascade_id FROM conversations
      WHERE (parent_id IS NULL OR parent_id = '')
      ORDER BY CASE WHEN last_viewed_ms > 0 THEN last_viewed_ms ELSE last_modified_ms END DESC
      LIMIT 1
    `).get();
    if (viewed?.cascade_id) return viewed.cascade_id;

    const latestCall = this.db.prepare(`
      SELECT cascade_id FROM model_calls
      ORDER BY timestamp_ms DESC, call_index DESC
      LIMIT 1
    `).get();
    return latestCall?.cascade_id || null;
  }

  listDistinctModels() {
    const rows = this.db.prepare(`
      SELECT DISTINCT model_display AS model
      FROM model_calls
      WHERE model_display != ''
      ORDER BY model_display ASC
    `).all();
    return rows.map(r => r.model);
  }

  getStatsOverview() {
    const counts = this.db.prepare(`
      SELECT
        COUNT(*) AS totalCalls,
        COUNT(DISTINCT cascade_id) AS totalConversations,
        MAX(timestamp_ms) AS latestCallMs
      FROM model_calls
    `).get();
    return {
      totalCalls: counts?.totalCalls || 0,
      totalConversations: counts?.totalConversations || 0,
      latestCallMs: counts?.latestCallMs || 0,
      lastSyncMs: Number(this.getMeta('last_sync_ms')) || 0,
      collectorMode: this.getMeta('collector_mode') || 'idle',
      lastError: this.getMeta('last_error') || '',
    };
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}
