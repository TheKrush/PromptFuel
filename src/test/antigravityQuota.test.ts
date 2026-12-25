import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAntigravityCliQuota, parseAntigravityQuotaSummary } from '../providers/antigravityQuota';

describe('Antigravity quota summary parsing', () => {
  it('preserves explicit groups and windows without carrying arbitrary provider identifiers', () => {
    const parsed = parseAntigravityQuotaSummary({ response: { groups: [
      { displayName: 'private identifier', buckets: [
        { bucketId: 'private identifier', window: '5h', remainingFraction: 0.25, resetTime: '2030-01-01T00:00:00Z' },
        { window: 'weekly', remainingFraction: 0.8 }
      ] },
      { buckets: [{ window: 'unknown', remainingFraction: 0 }] }
    ] } });
    assert.deepEqual(parsed, { status: 'complete', buckets: [
      { group: 1, bucket: 1, window: '5h', remainingPercent: 25, resetAtEpochSeconds: 1893456000 },
      { group: 1, bucket: 2, window: 'weekly', remainingPercent: 80 },
      { group: 2, bucket: 1, window: 'other', remainingPercent: 0 }
    ] });
  });

  it('rejects missing, malformed, out-of-range and oversized data without inventing usage', () => {
    assert.deepEqual(parseAntigravityQuotaSummary({ response: { groups: [{ buckets: [
      {}, { remainingFraction: null }, { remainingFraction: -1 }, { remainingFraction: 1.1 }, { remainingFraction: NaN }
    ] }] } }), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityQuotaSummary({ response: { groups: Array(65).fill({}) } }), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityQuotaSummary({ response: { groups: [] } }), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityQuotaSummary({ response: { groups: [{ buckets: [] }] } }), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityQuotaSummary(null), { status: 'invalid', buckets: [] });
  });

  it('does not infer a window from the reset timestamp or accept an invalid reset', () => {
    assert.deepEqual(parseAntigravityQuotaSummary({ response: { groups: [{ buckets: [
      { remainingFraction: 1, resetTime: 'invalid' }
    ] }] } }), { status: 'partial', buckets: [{ group: 1, bucket: 1, window: 'other', remainingPercent: 100 }] });
  });

  it('reports partial coverage when valid and malformed buckets are mixed', () => {
    const summary = parseAntigravityQuotaSummary({ response: { groups: [{ buckets: [
      { remainingFraction: 0.5, window: 'weekly' }, { remainingFraction: '0.5' }
    ] }, { buckets: Array(33).fill({}) }] } });
    assert.deepEqual(summary, { status: 'partial', buckets: [{ group: 1, bucket: 1, window: 'weekly', remainingPercent: 50 }] });
  });

  it('rejects a syntactically valid but impossible calendar date', () => {
    const summary = parseAntigravityQuotaSummary({ response: { groups: [{ buckets: [
      { remainingFraction: 0.5, resetTime: '2030-02-30T00:00:00Z' }
    ] }] } });
    assert.deepEqual(summary, { status: 'partial', buckets: [{ group: 1, bucket: 1, window: 'other', remainingPercent: 50 }] });
  });
});

describe('Antigravity CLI 1.6.4 quota parsing', () => {
  it('parses both independent quota pools and all four recognized buckets from the 1.6.4 schema', () => {
    const result = parseAntigravityCliQuota({
      conversation_id: 'synthetic-conv-id',
      status: 'SUCCESS',
      response: 'raw text',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.92, reset_time: '2030-01-04T00:00:00Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.93, reset_time: '2030-01-01T05:00:00Z' }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.04, reset_time: '2030-01-04T01:00:00Z' },
                { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 }
              ]
            }
          ]
        }
      }
    });
    assert.equal(result.status, 'complete');
    assert.deepEqual(result.buckets, [
      { group: 1, bucket: 1, window: 'weekly', remainingPercent: 92, resetAtEpochSeconds: 1893715200, pool: 'gemini', bucketId: 'gemini-weekly' },
      { group: 1, bucket: 2, window: '5h', remainingPercent: 93, resetAtEpochSeconds: 1893474000, pool: 'gemini', bucketId: 'gemini-5h' },
      { group: 2, bucket: 1, window: 'weekly', remainingPercent: 4, resetAtEpochSeconds: 1893718800, pool: 'claude-gpt', bucketId: '3p-weekly' },
      { group: 2, bucket: 2, window: '5h', remainingPercent: 100, pool: 'claude-gpt', bucketId: '3p-5h' }
    ]);
  });

  it('handles explicit zero remaining without treating missing remaining_fraction as zero', () => {
    const result = parseAntigravityCliQuota({
      status: 'SUCCESS',
      command: { data: { groups: [{ buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-04T00:00:00Z' },
        { id: 'gemini-5h', window: '5h', reset_time: '2030-01-01T05:00:00Z' }
      ] }] } }
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.buckets.length, 1);
    assert.equal(result.buckets[0].remainingPercent, 0);
    assert.equal(result.buckets[0].bucketId, 'gemini-weekly');
  });

  it('ignores duplicate recognized buckets and keeps unknown buckets unmapped', () => {
    const result = parseAntigravityCliQuota({
      status: 'SUCCESS',
      command: { data: { groups: [{ buckets: [
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.7 },
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.2 },
        { id: 'future-pool-bucket', window: 'weekly', remaining_fraction: 0.6 }
      ] }] } }
    });
    assert.equal(result.status, 'partial');
    assert.equal(result.buckets.length, 2);
    assert.equal(result.buckets[0].remainingPercent, 70);
    assert.equal(result.buckets[0].pool, 'gemini');
    assert.equal(result.buckets[1].pool, undefined);
    assert.equal(result.buckets[1].bucketId, undefined);
  });

  it('rejects unsuccessful command status, missing, and oversized CLI structures', () => {
    assert.deepEqual(parseAntigravityCliQuota({ status: 'ERROR', command: { data: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5 }] }] } } }), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityCliQuota({}), { status: 'invalid', buckets: [] });
    assert.deepEqual(parseAntigravityCliQuota({ command: { data: { groups: Array(65).fill({}) } } }), { status: 'invalid', buckets: [] });
  });
});
