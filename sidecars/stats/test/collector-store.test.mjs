import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseDurationSeconds,
  parseGeneratorEntry,
  parseTranscriptLines,
  TelemetryCollector,
} from '../lib/collector.mjs';
import { StatsStore } from '../lib/store.mjs';

test('parseDurationSeconds supports protobuf strings, numbers, ms, and objects', () => {
  assert.ok(Math.abs(parseDurationSeconds('7.472507200s') - 7.4725072) < 1e-6);
  assert.equal(parseDurationSeconds('250ms'), 0.25);
  assert.equal(parseDurationSeconds({ seconds: 3, nanos: 500_000_000 }), 3.5);
  assert.equal(parseDurationSeconds(1.25), 1.25);
  assert.equal(parseDurationSeconds('invalid'), null);
});

test('parseGeneratorEntry tolerates camelCase and snake_case schemas', () => {
  const camel = parseGeneratorEntry({
    stepIndices: [3],
    chatModel: {
      modelDisplayName: 'Gemini Neon (High)',
      model: 'gemini-4-neon-high',
      timeToFirstToken: '1.5s',
      streamingDuration: '8.0s',
      usage: { inputTokens: 12000, cacheReadTokens: 18000, outputTokens: 640, thinkingOutputTokens: 120 },
    },
  }, 0, { cascadeId: 'conv-1', isSubagent: false, fallbackTimestampMs: 1700000000000 });

  assert.equal(camel.modelDisplay, 'Gemini Neon (High)');
  assert.equal(camel.inputTokens, 12000);
  assert.equal(camel.cacheReadTokens, 18000);
  assert.equal(camel.outputTokens, 640);
  assert.equal(camel.thinkingTokens, 120);
  assert.equal(camel.ttftSec, 1.5);
  assert.equal(camel.streamSec, 8.0);

  const snake = parseGeneratorEntry({
    step_indices: [5],
    chat_model: {
      model_name: 'gemini-4-hydrogen',
      time_to_first_token: '0.9s',
      streaming_duration: '4.0s',
      token_usage: { prompt_tokens: 500, cachedContentTokenCount: 1500, candidatesTokenCount: 200 },
    },
  }, 1, { cascadeId: 'conv-1', isSubagent: true, fallbackTimestampMs: 1700000002000 });

  assert.equal(snake.inputTokens, 500);
  assert.equal(snake.cacheReadTokens, 1500);
  assert.equal(snake.outputTokens, 200);
  assert.equal(snake.isSubagent, true);
});

test('TelemetryCollector upgrades transcript fallback with LS RPC data without losing precision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-collect-'));
  try {
    const brainDir = join(dir, 'brain');
    const cid = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(brainDir, cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'transcript.jsonl'), [
      JSON.stringify({
        step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
        created_at: '2026-12-22T08:25:00Z', model: 'gemini-4-neon-high',
        input_tokens: 18490, cache_read_tokens: 0, output_tokens: 817,
      }),
    ].join('\n'), 'utf8');

    const store = new StatsStore(join(dir, 'stats.db'));

    // Phase 1: Language Server unavailable -> falls back to transcript.jsonl cleanly
    const failingLs = { call: async () => { throw new Error('LS unreachable'); } };
    const c1 = new TelemetryCollector({ ls: failingLs, store, brainDir });
    const r1 = await c1.syncNow();
    assert.equal(r1.mode, 'transcript_fallback');
    assert.equal(store.queryCalls().length, 1);
    assert.equal(store.queryCalls()[0].ttftSec, null);

    // Phase 2: Language Server online -> enriches same record with TTFT and streamingDuration
    const liveLs = {
      call: async method => {
        if (method === 'GetAllCascadeTrajectories') {
          return {
            trajectorySummaries: {
              [cid]: { summary: 'Test Chat', status: 'IDLE', stepCount: 5, lastModifiedTime: '2026-12-22T08:26:00Z' },
            },
          };
        }
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          return {
            generatorMetadata: [{
              stepIndices: [3],
              chatModel: {
                modelDisplayName: 'Gemini Neon (High)',
                model: 'gemini-4-neon-high',
                timeToFirstToken: '2.1s',
                streamingDuration: '9.5s',
                usage: { inputTokens: 18490, cacheReadTokens: 0, outputTokens: 817 },
              },
            }],
          };
        }
        return {};
      },
    };

    const c2 = new TelemetryCollector({ ls: liveLs, store, brainDir });
    const r2 = await c2.syncNow();
    assert.equal(r2.mode, 'ls_rpc');

    const calls = store.queryCalls();
    assert.equal(calls.length, 1); // deduplicated on (cascade_id, call_index)
    assert.equal(calls[0].ttftSec, 2.1);
    assert.equal(calls[0].streamSec, 9.5);
    assert.equal(calls[0].source, 'ls_rpc');
    assert.equal(calls[0].timestampMs, Date.parse('2026-12-22T08:25:00Z'));

    // Also verify parseTranscriptLines helper
    const parsed = parseTranscriptLines(
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-22T08:00:00Z', model: 'gemini-4-neon-high', input_tokens: 100, cache_read_tokens: 900, output_tokens: 50 }),
      'c2',
    );
    assert.equal(parsed.fallbackCalls.length, 1);
    assert.equal(parsed.stepTimestamps.get(1), Date.parse('2026-12-22T08:00:00Z'));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp cleanup */ }
  }
});

test('TelemetryCollector discovers historical conversations via ListConversations and brain dir even when GetAllCascadeTrajectories returns only current session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hist-'));
  try {
    const brainDir = join(dir, 'brain');
    const curId = '11111111-1111-1111-1111-111111111111';
    const histRpcId = '22222222-2222-2222-2222-222222222222';
    const histFallbackId = '33333333-3333-3333-3333-333333333333';

    const fbLogs = join(brainDir, histFallbackId, '.system_generated', 'logs');
    mkdirSync(fbLogs, { recursive: true });
    writeFileSync(join(fbLogs, 'transcript.jsonl'), JSON.stringify({
      step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
      created_at: '2026-12-22T06:00:00Z', model: 'gemini-4-hydrogen',
      input_tokens: 3000, cache_read_tokens: 7000, output_tokens: 400,
    }) + '\n', 'utf8');

    const ls = {
      call: async (method, body, _timeout, service) => {
        if (method === 'GetAllCascadeTrajectories') {
          return {
            trajectorySummaries: {
              [curId]: { summary: 'Current Chat', status: 'RUNNING', stepCount: 2, lastModifiedTime: '2026-12-22T09:00:00Z' },
            },
          };
        }
        if (method === 'ListConversations' && service?.includes('ConversationService')) {
          return {
            conversations: [
              { id: curId, annotations: { title: 'Current Chat' }, state: { updateTime: '2026-12-22T09:00:00Z', runState: 'RUN_STATE_RUNNING' } },
              { id: histRpcId, annotations: { title: 'Earlier Today Chat' }, state: { updateTime: '2026-12-22T07:00:00Z', runState: 'RUN_STATE_IDLE' } },
            ],
            nextPageToken: '',
          };
        }
        if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          if (body.cascadeId === curId) {
            return {
              generatorMetadata: [{
                chatModel: { modelDisplayName: 'Gemini Neon (High)', timeToFirstToken: '1.5s', streamingDuration: '5.0s', usage: { inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 500 } },
              }],
            };
          }
          if (body.cascadeId === histRpcId) {
            return {
              generatorMetadata: [{
                chatModel: { modelDisplayName: 'Gemini 4 Carbon', timeToFirstToken: '2.0s', streamingDuration: '8.0s', usage: { inputTokens: 2000, cacheReadTokens: 8000, outputTokens: 800 } },
              }],
            };
          }
          return { generatorMetadata: [] };
        }
        return {};
      },
    };

    const store = new StatsStore(join(dir, 'stats.db'));
    const collector = new TelemetryCollector({ ls, store, brainDir });
    await collector.syncNow({ forceFullDiscovery: true });

    const allCalls = store.queryCalls();
    const curCalls = store.queryCalls({ cascadeId: curId });
    assert.equal(curCalls.length, 1);
    assert.equal(allCalls.length, 3);
    assert.deepEqual(new Set(allCalls.map(c => c.cascadeId)), new Set([curId, histRpcId, histFallbackId]));
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* Windows temp cleanup */ }
  }
});
