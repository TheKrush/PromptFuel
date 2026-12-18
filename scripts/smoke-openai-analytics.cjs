#!/usr/bin/env node

'use strict';

// Smoke test for the OpenAI Analytics dashboard tab:
// - the dormant analytics tab is absent from the live panel view
// - the webview renderer emits the toolbar, metric cards, client/daily-by-client/
//   daily/allowance/attribution/coverage sections for a loaded snapshot
// - absolute metrics render from the workspace endpoint rows, endpoint-2 rows stay
//   in their own section, and freshness never renders as "just now ago"
// - the unavailable state degrades to a plain empty message
// - models without the analytics view model render no OpenAI sections
// - no auth-shaped material ever reaches rendered HTML
// - the renderer still funnels non-OpenAI tabs through scopeProvidersByTab ->
//   scopeDetailsByTab -> renderDashboardForSources (guard for future edits)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function main() {
  const repoRoot = path.resolve(__dirname, '..');
  // Production entry points must not reach the dormant analytics implementation.
  const pending = [path.join(repoRoot, 'out', 'extension.js')];
  const visited = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (visited.has(file)) continue;
    visited.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/require\(["'](\.[^"']+)["']\)/g)) {
      const dependency = require.resolve(path.resolve(path.dirname(file), match[1]));
      assert.doesNotMatch(dependency, /openAiAnalytics(?:Controller|Dashboard)?\.js$/i, 'production must not load analytics or its controller');
      if (dependency.endsWith('.js')) pending.push(dependency);
    }
  }
  const { buildUsageDashboardModel } = require(path.join(repoRoot, 'out', 'panel', 'usageDashboardModel.js'));
  const { buildOpenAiAnalyticsDashboard } = require(path.join(repoRoot, 'out', 'panel', 'dashboard', 'openAiAnalyticsDashboard.js'));

  // --- Static source guards -------------------------------------------------

  const viewSource = fs.readFileSync(path.join(repoRoot, 'src', 'panel', 'promptFuelPanelView.ts'), 'utf8');
  assert.doesNotMatch(
    viewSource,
    /data-provider-tab="openai"[\s\S]*?>OpenAI Analytics<\/button>/,
    'panel view omits the disabled OpenAI Analytics tab button'
  );

  const webviewScript = fs.readFileSync(path.join(repoRoot, 'media', 'promptFuelPanel.js'), 'utf8');
  assert.match(
    webviewScript,
    /function renderUsageDashboardSections[\s\S]*scopeProvidersByTab[\s\S]*scopeDetailsByTab[\s\S]*renderDashboardForSources/,
    'renderUsageDashboardSections still builds one context and enters renderDashboardForSources'
  );
  assert.match(
    webviewScript,
    /command:\s*'refreshOpenAiAnalytics'/,
    'range controls post the refreshOpenAiAnalytics command'
  );

  // --- View model fixtures --------------------------------------------------

  const resetEpoch = Math.floor((Date.now() + 90 * 60 * 1000) / 1000);
  const snapshot = {
    fetchedAtEpochMs: Date.now(),
    range: { startDate: '2026-12-11', endDate: '2026-12-17', days: 7 },
    account: { label: 'ChatGPT account' },
    allowanceHistory: {
      days: 7,
      windows: [
        { windowMinutes: 300, label: '5h', usedPercent: 42.5, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-17' },
        { windowMinutes: 10080, label: 'weekly', usedPercent: 120, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-17', credits: 250 },
        { windowMinutes: 300, label: '5h', usedPercent: 10, resetsAtEpochSeconds: resetEpoch, observedDateKey: '2026-12-16' }
      ]
    },
    dailyByClient: [
      {
        dateKey: '2026-12-16',
        totalTokens: 1500,
        clients: [
          { client: 'cli', label: 'Codex CLI', totalTokens: 1000, inputTokens: 800, outputTokens: 200, cachedInputTokens: 500, uncachedInputTokens: 300 },
          { client: 'work_web', label: 'ChatGPT Work Web', totalTokens: 500 }
        ]
      },
      {
        dateKey: '2026-12-17',
        totalTokens: 2500,
        clients: [
          { client: 'cli', label: 'Codex CLI', totalTokens: 2000, inputTokens: 1600, outputTokens: 400, cachedInputTokens: 1000, uncachedInputTokens: 600 },
          { client: 'work_web', label: 'ChatGPT Work Web', totalTokens: 500 }
        ]
      }
    ],
    workspaceDaily: [
      {
        dateKey: '2026-12-17',
        totalTokens: 900,
        clients: [{ client: 'work_mobile', label: 'ChatGPT Work Mobile', totalTokens: 900 }]
      }
    ],
    dailyAttribution: [
      {
        dateKey: '2026-12-16',
        breakdowns: [
          {
            dimension: 'surface',
            label: 'Surface',
            denominatorVerified: false,
            entries: [
              { id: 'cli', label: 'Codex CLI', percent: 60 },
              { id: 'work_web', label: 'ChatGPT Work Web', percent: 40 }
            ]
          },
          {
            dimension: 'thread_source',
            label: 'Thread source',
            denominatorVerified: false,
            entries: [
              { id: 'direct', label: 'Direct', percent: 55 },
              { id: 'subagent', label: 'Subagent', percent: 45 }
            ]
          }
        ]
      },
      {
        dateKey: '2026-12-17',
        breakdowns: [
          {
            dimension: 'surface',
            label: 'Surface',
            denominatorVerified: false,
            entries: [{ id: 'cli', label: 'Codex CLI', percent: 120 }]
          },
          {
            dimension: 'thread_source',
            label: 'Thread source',
            denominatorVerified: false,
            entries: [
              { id: 'direct', label: 'Direct', percent: 55 },
              { id: 'subagent', label: 'Subagent', percent: 45 }
            ]
          }
        ]
      }
    ],
    endpoints: {
      planLimitHistory: { status: 'ok', httpStatus: 200 },
      dailyTokenUsage: { status: 'ok', httpStatus: 200 },
      workspaceUsage: { status: 'ok', httpStatus: 200 }
    },
    freshness: 'live',
    accountingComplete: false,
    approximate: true
  };

  const analytics = buildOpenAiAnalyticsDashboard(snapshot, {
    codexEnabled: true,
    liveQuota: {
      fiveHour: { usedPercentage: 42.5, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' },
      sevenDay: { usedPercentage: 120, resetsAtEpochSeconds: resetEpoch, sourceKind: 'authenticated' }
    }
  });
  assert.equal(analytics.available, true, 'fixture snapshot produces an available view model');

  const withAnalytics = buildUsageDashboardModel({
    states: [],
    enabledProviders: ['claude', 'codex'],
    openaiAnalytics: analytics
  });
  assert.ok(
    withAnalytics.tabs.some(tab => tab.key === 'openai'),
    'model carries the OpenAI Analytics tab when analytics are wired in'
  );

  const withoutAnalytics = buildUsageDashboardModel({
    states: [],
    enabledProviders: ['claude', 'codex']
  });
  assert.equal(
    withoutAnalytics.tabs.some(tab => tab.key === 'openai'),
    false,
    'model without analytics keeps its original tab set'
  );

  // --- Webview sandbox ------------------------------------------------------

  const instrumentedScript = webviewScript.replace(
    /\}\)\(\);\s*$/,
    'globalThis.__openAiAnalyticsTest = { renderUsageDashboardSections: renderUsageDashboardSections, renderOpenAiAnalyticsTab: renderOpenAiAnalyticsTab, dashboardTabLabel: dashboardTabLabel, setProviderTab: function(tab) { currentUsageProviderTab = tab; }, getProviderTab: function() { return currentUsageProviderTab; } }; })();'
  );
  assert.notEqual(instrumentedScript, webviewScript, 'instrumentation injection landed');

  const fakeElements = {};
  const fakeElementForId = id => {
    if (!fakeElements[id]) {
      fakeElements[id] = {
        value: '',
        className: '',
        disabled: false,
        hidden: false,
        textContent: '',
        innerHTML: '',
        addEventListener: () => undefined,
        getAttribute: () => null,
        classList: { add: () => undefined, remove: () => undefined }
      };
    }
    return fakeElements[id];
  };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: () => undefined }),
    document: {
      getElementById: id => fakeElementForId(id),
      querySelector: () => fakeElementForId('__query'),
      querySelectorAll: () => []
    },
    window: { addEventListener: () => undefined },
    setTimeout: () => undefined
  };
  vm.runInNewContext(instrumentedScript, sandbox);
  const api = sandbox.__openAiAnalyticsTest;
  assert.equal(typeof api.renderUsageDashboardSections, 'function', 'renderer instrumentation exposed');

  const authShapePattern = /Bearer\s|access_token|Authorization|account_id/i;
  function assertNoAuthLeak(html, label) {
    assert.equal(authShapePattern.test(html), false, `${label} must not contain auth-shaped material`);
  }

  // --- Loaded state ---------------------------------------------------------

  api.setProviderTab('openai');
  api.renderUsageDashboardSections(withAnalytics);

  const cardsHtml = fakeElementForId('usageDashboardCards').innerHTML;
  const detailsHtml = fakeElementForId('usageDetails').innerHTML;
  const copyText = fakeElementForId('usageAtAGlanceCopy').textContent;
  const titleHtml = fakeElementForId('usageAtAGlanceTitle').innerHTML;

  assert.equal(fakeElementForId('usageDashboardCards').className, 'openai-analytics-cards', 'OpenAI tab swaps the cards container class');
  assert.match(titleHtml, /OpenAI Analytics/, 'section title switches to OpenAI Analytics');
  assert.match(copyText, /Provider-reported/, 'section copy explains the provider-reported source');

  assert.match(cardsHtml, /openai-analytics-toolbar/, 'toolbar renders');
  assert.match(cardsHtml, /openai-freshness openai-freshness-live/, 'live freshness badge renders');
  assert.match(cardsHtml, /data-openai-days="7"[^>]*aria-pressed="true"/, 'selected range button renders active');
  assert.match(cardsHtml, /data-openai-days="30"/, '30d range button renders');
  assert.match(cardsHtml, /openai-metadata-line/, 'metadata lines render');
  assert.match(cardsHtml, /42\.5% used/, '5h allowance card renders');
  assert.match(cardsHtml, /120% used/, 'weekly overage above 100% renders unclamped');
  assert.match(cardsHtml, /API-equivalent|estimate/i, 'cost-estimate card renders in some form');

  for (const heading of ['Usage by client', 'Daily token usage', 'Daily usage', 'Allowance history', 'Attribution', 'Coverage']) {
    assert.match(detailsHtml, new RegExp(heading), `"${heading}" section renders`);
  }
  assert.equal(detailsHtml.includes('<span>Workspace usage</span>'), false, 'the redundant workspace section heading is gone');

  assert.match(detailsHtml, /never added to them/, 'client section states provider rows are never added to local Codex totals');
  assert.match(detailsHtml, /Codex CLI/, 'known surface labels render');
  assert.match(detailsHtml, /3\.0K/, 'endpoint-2 aggregated client totals render in their own section');
  assert.match(detailsHtml, /openai-daily-bar/, 'daily bar chart renders');
  assert.match(detailsHtml, /250 credits/, 'credits render as credits');
  assert.equal(/\$\s?\d/.test(detailsHtml), false, 'credits are never rendered as money');
  assert.match(detailsHtml, /openai-attribution-day-controls/, 'attribution day selector renders');
  assert.match(detailsHtml, /never summed/, 'attribution never-sum note renders');
  assert.match(detailsHtml, /120%/, 'attribution overage percent label renders');
  assert.match(detailsHtml, /Subagent/, 'direct-vs-subagent attribution renders');
  assert.match(detailsHtml, /ChatGPT Work Mobile/, 'workspace endpoint rows drive the primary client section');
  assert.match(detailsHtml, /from the workspace usage endpoint/, 'client section names its authoritative source');
  assert.match(cardsHtml, /Live · just now/, 'freshness renders a readable age label');
  assert.equal(cardsHtml.includes('just now ago'), false, 'freshness never renders "just now ago"');
  assert.match(detailsHtml, /openai-endpoint-status openai-endpoint-ok/, 'endpoint coverage statuses render');
  assert.equal((detailsHtml.match(/openai-endpoint-ok/g) || []).length, 3, 'all three endpoint statuses render');
  assert.match(detailsHtml, /never affects the Codex or Claude dashboards/, 'coverage note explains dashboard isolation');

  assertNoAuthLeak(cardsHtml, 'cards HTML');
  assertNoAuthLeak(detailsHtml, 'details HTML');
  assertNoAuthLeak(titleHtml, 'title HTML');
  assertNoAuthLeak(JSON.stringify(withAnalytics), 'serialized usage model');

  // --- Unavailable state ----------------------------------------------------

  const unavailable = buildOpenAiAnalyticsDashboard(undefined, { codexEnabled: true });
  const unavailableModel = buildUsageDashboardModel({
    states: [],
    enabledProviders: ['claude', 'codex'],
    openaiAnalytics: unavailable
  });
  api.setProviderTab('openai');
  api.renderUsageDashboardSections(unavailableModel);

  const unavailableCards = fakeElementForId('usageDashboardCards').innerHTML;
  const unavailableDetails = fakeElementForId('usageDetails').innerHTML;
  assert.match(unavailableCards, /usage-empty/, 'unavailable state renders an empty container');
  assert.match(unavailableCards, /not been loaded/, 'unavailable state explains analytics have not loaded');
  assert.equal(unavailableDetails.includes('openai-analytics-section'), false, 'unavailable state renders no OpenAI sections');
  assertNoAuthLeak(unavailableCards, 'unavailable cards HTML');

  // --- No-analytics model never renders OpenAI sections ----------------------

  api.setProviderTab('overview');
  api.renderUsageDashboardSections(withoutAnalytics);
  const overviewDetails = fakeElementForId('usageDetails').innerHTML;
  assert.equal(
    overviewDetails.includes('openai-analytics-section'),
    false,
    'models without analytics render no OpenAI sections on any tab'
  );
  assert.equal(api.dashboardTabLabel(withoutAnalytics, 'openai'), 'OpenAI Analytics', 'tab label fallback stays readable');

  console.log('smoke-openai-analytics: OK');
}

main();
