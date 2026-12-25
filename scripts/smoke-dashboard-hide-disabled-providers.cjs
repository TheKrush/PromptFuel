#!/usr/bin/env node

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const { buildUsageDashboardModel } = require(path.join(repoRoot, 'out', 'panel', 'usageDashboardModel.js'));

  const claudeState = {
    provider: 'claude',
    source: 'local statusLine/hook state',
    stale: false,
    lastUpdatedEpochMs: Date.now()
  };

  const codexState = {
    provider: 'codex',
    source: 'Codex completed-turn bridge status',
    stale: false,
    lastUpdatedEpochMs: Date.now(),
    diagnosticSeverity: 'info',
    diagnostics: {
      usageFieldsFound: true,
      quotaFieldsFound: false
    }
  };

  // ── Scenario 1: Claude only ──────────────────────────────────────────────

  {
    const model = buildUsageDashboardModel({ states: [claudeState, codexState], enabledProviders: ['claude'] });

    assert.deepEqual(model.providers.map(provider => provider.provider), ['claude'], 'providers array excludes disabled Codex');

    const codexHistoryKeys = ['codexHistoryRange', 'codexHistoryTokens', 'codexHistoryActivity', 'codexHistoryCache'];
    const codexHistoryCards = model.details.cards.filter(c => codexHistoryKeys.includes(c.key));
    assert.equal(codexHistoryCards.length, 0, 'codex history cards excluded when codex disabled');

    assert.equal(model.details.cards.find(c => c.key === 'codexBridgeStatus'), undefined, 'codex bridge status card excluded when codex disabled');

    assert.equal(model.details.codexHistoryChart, undefined, 'codex history chart undefined when codex disabled');
    assert.equal(model.details.codexModelDistribution, undefined, 'codex model distribution undefined when codex disabled');

    console.log('PASS: Claude only hides Codex sections');
  }

  // ── Scenario 2: Codex only ──────────────────────────────────────────────

  {
    const model = buildUsageDashboardModel({ states: [claudeState, codexState], enabledProviders: ['codex'] });

    assert.deepEqual(model.providers.map(provider => provider.provider), ['codex'], 'providers array excludes disabled Claude');

    const claudeHistoryKeys = ['historyRange', 'historyTokens', 'historyActivity', 'historyCache'];
    const claudeHistoryCards = model.details.cards.filter(c => claudeHistoryKeys.includes(c.key));
    assert.equal(claudeHistoryCards.length, 0, 'claude history cards excluded when claude disabled');

    assert.equal(model.details.historyChart, undefined, 'claude history chart undefined when claude disabled');
    assert.equal(model.details.modelDistribution, undefined, 'claude model distribution undefined when claude disabled');

    assert.equal(model.details.cards.find(c => c.key === 'codexBridgeStatus'), undefined, 'codex bridge status card absent from public dashboard');
    assert.equal(model.details.codexHistoryChart.available, false, 'codex history chart unavailable when no codexCorrelatedHistory arg');
    assert.equal(model.details.codexModelDistribution.available, false, 'codex model distribution unavailable when no codexCorrelatedHistory arg');

    console.log('PASS: Codex only hides Claude sections');
  }

  // ── Scenario 3: Both enabled (default) ───────────────────────────────────

  {
    const model = buildUsageDashboardModel({ states: [claudeState, codexState] });

    const claudeHistoryKeys = ['historyRange', 'historyTokens', 'historyActivity', 'historyCache'];
    const claudeHistoryCards = model.details.cards.filter(c => claudeHistoryKeys.includes(c.key));
    assert.equal(claudeHistoryCards.length, 0, 'Claude no longer emits legacy base history cards; range views drive the renderer');

    const codexHistoryKeys = ['codexHistoryRange', 'codexHistoryTokens', 'codexHistoryActivity', 'codexHistoryCache'];
    const codexHistoryCards = model.details.cards.filter(c => codexHistoryKeys.includes(c.key));
    assert.equal(codexHistoryCards.length, 0, 'Codex no longer emits legacy base history cards; range views drive the renderer');

    assert.equal(model.details.cards.find(c => c.key === 'codexBridgeStatus'), undefined, 'codex bridge status card absent from public dashboard');

    assert.equal(typeof model.details.historyChart, 'object', 'claude history chart present when claude enabled');
    assert.equal(typeof model.details.modelDistribution, 'object', 'claude model distribution present when claude enabled');
    assert.equal(typeof model.details.codexHistoryChart, 'object', 'codex history chart present when codex enabled');
    assert.equal(typeof model.details.codexModelDistribution, 'object', 'codex model distribution present when codex enabled');

    console.log('PASS: Both enabled preserves current sections');
  }

  {
    const codexCorrelatedHistory = {
      available: true,
      rangeLabel: '2026-05-12 to 2026-05-13',
      totalDays: 2,
      activeDays: 1,
      assistantMessages: 2,
      inputTokens: 3000,
      outputTokens: 5000,
      cacheCreationInputTokens: 500,
      cacheReadInputTokens: 0,
      reasoningOutputTokens: 600,
      totalTokens: 8600,
      filesFound: 1,
      filesInspected: 1,
      recordsRead: 10,
      recordsMatched: 2,
      fileReadErrors: 0,
      skippedMissingTokenData: 0,
      skippedMissingModel: 0,
      skippedMissingBaseline: 0,
      skippedNegativeDelta: 0,
      skippedTaskStartedWithoutTurnId: 0,
      skippedTokenCountOutsideTurn: 0,
      skippedCloseWithoutTurn: 0,
      skippedCompletionTimestampMissing: 0,
      modelUsage: [
        {
          model: 'gpt-4.5-2026-05-13',
          assistantMessages: 1,
          inputTokens: 1000,
          outputTokens: 2000,
          cacheCreationInputTokens: 200,
          cacheReadInputTokens: 0,
          reasoningOutputTokens: 300,
          totalTokens: 3300
        },
        {
          model: '<synthetic>:o3-20260513',
          assistantMessages: 1,
          inputTokens: 2000,
          outputTokens: 3000,
          cacheCreationInputTokens: 300,
          cacheReadInputTokens: 0,
          reasoningOutputTokens: 300,
          totalTokens: 5300
        }
      ],
      days: [
        {
          available: true,
          dateKey: '2026-05-13',
          dateLabel: '2026-05-13',
          assistantMessages: 2,
          inputTokens: 3000,
          outputTokens: 5000,
          cacheCreationInputTokens: 500,
          cacheReadInputTokens: 0,
          reasoningOutputTokens: 600,
          totalTokens: 8600,
          models: ['gpt-4.5-2026-05-13', '<synthetic>:o3-20260513'],
          correlatedTurns: 2,
          filesFound: 1,
          filesInspected: 1,
          recordsRead: 10,
          recordsMatched: 2,
          fileReadErrors: 0,
          skippedMissingTokenData: 0,
          skippedMissingModel: 0,
          skippedMissingBaseline: 0,
          skippedNegativeDelta: 0,
          modelUsage: [
            {
              model: 'gpt-4.5-2026-05-13',
              assistantMessages: 1,
              inputTokens: 1000,
              outputTokens: 2000,
              cacheCreationInputTokens: 200,
              cacheReadInputTokens: 0,
              reasoningOutputTokens: 300,
              totalTokens: 3300
            },
            {
              model: '<synthetic>:o3-20260513',
              assistantMessages: 1,
              inputTokens: 2000,
              outputTokens: 3000,
              cacheCreationInputTokens: 300,
              cacheReadInputTokens: 0,
              reasoningOutputTokens: 300,
              totalTokens: 5300
            }
          ]
        }
      ]
    };

    const model = buildUsageDashboardModel({ states: [codexState], codexCorrelatedHistory: codexCorrelatedHistory, enabledProviders: ['codex'] });
    const labels = model.details.codexModelDistribution.segments.map(segment => segment.label);
    assert.ok(labels.includes('gpt-4.5'), 'gpt model label keeps gpt prefix while stripping date suffix');
    assert.ok(labels.includes('<synthetic>'), 'synthetic Codex model label collapses to synthetic marker');
    assert.equal(model.details.codexHistoryChart.points[0].models[0].label, 'gpt-4.5', 'history point keeps gpt prefix');

    console.log('PASS: Codex model labels normalize date suffixes without stripping gpt prefix');
  }

  // ── #193: Filtered states array excludes provider cards ─────────────────

{
  // Simulate extension.ts filtering: only codex state + codex enabled
  const model = buildUsageDashboardModel({ states: [codexState], enabledProviders: ['codex'] });
  assert.equal(model.providers.length, 1, 'providers has only codex when claude state excluded');
  assert.equal(model.providers[0].provider, 'codex', 'remaining provider is codex');

  // Same with claude-only
  const claudeModel = buildUsageDashboardModel({ states: [claudeState], enabledProviders: ['claude'] });
  assert.equal(claudeModel.providers.length, 1, 'providers has only claude when codex state excluded');
  assert.equal(claudeModel.providers[0].provider, 'claude', 'remaining provider is claude');
  console.log('PASS: Filtered provider states exclude provider cards for filtered-out providers');
}

console.log('\nAll dashboard hide-disabled-providers smoke tests passed.');
}

main();
