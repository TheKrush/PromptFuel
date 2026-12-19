#!/usr/bin/env node

'use strict';

// Smoke test for the OpenAI Analytics dashboard tab:
// - the tab button exists in the panel view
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
  const { buildUsageDashboardModel } = require(path.join(repoRoot, 'out', 'panel', 'usageDashboardModel.js'));
  const { buildOpenAiAnalyticsDashboard } = require(path.join(repoRoot, 'out', 'panel', 'dashboard', 'openAiAnalyticsDashboard.js'));

  // --- Static source guards -------------------------------------------------

  const viewSource = fs.readFileSync(path.join(repoRoot, 'src', 'panel', 'promptFuelPanelView.ts'), 'utf8');
  assert.match(
    viewSource,
    /data-provider-tab="openai"[\s\S]*?>OpenAI Analytics<\/button>/,
    'panel view renders the OpenAI Analytics tab button'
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
      let html = '';
      fakeElements[id] = {
        value: '',
        className: '',
        disabled: false,
        hidden: false,
        textContent: '',
        writes: 0,
        listeners: {},
        get innerHTML() { return html; },
        set innerHTML(next) { html = next; this.writes += 1; },
        addEventListener(type, listener) { (this.listeners[type] = this.listeners[type] || []).push(listener); },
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
  assert.doesNotMatch(cardsHtml, /API-equivalent estimate|not attributed to models/i, 'unsupported cost estimate is omitted');

  for (const heading of ['Usage by client', 'Daily token usage', 'Daily tokens', 'Allowance history', 'Attribution', 'Coverage']) {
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
  const attributionHtml = detailsHtml.slice(detailsHtml.indexOf('openaiSlot-attribution'), detailsHtml.indexOf('openaiSlot-coverage'));
  assert.match(attributionHtml, />45\.8%</, 'daily attribution renders as shares of the selected day');
  assert.doesNotMatch(attributionHtml, />120%</, 'the reported daily value is not shown as a share');
  assert.match(attributionHtml, /Daily shares are not combined/, 'daily note renders with daily shares');
  assert.match(attributionHtml, /Subagent/, 'direct-vs-subagent attribution renders');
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

  // --- Day selection survives background updates ----------------------------

  const day = (dateKey, percent) => ({
    dateKey,
    label: `label ${dateKey}`,
    breakdowns: [{ label: 'Surface', entries: [{ id: 'cli', label: 'Codex CLI', barPercent: percent, percentLabel: `${percent}% on ${dateKey}` }] }]
  });
  const withDays = days => ({
    ...withAnalytics,
    openaiAnalytics: {
      ...withAnalytics.openaiAnalytics,
      attributionSection: { ...withAnalytics.openaiAnalytics.attributionSection, available: true, days }
    }
  });
  const select = fakeElementForId('openaiAttributionDay');
  const body = fakeElementForId('openaiAttributionBody');
  const details = fakeElementForId('usageDetails');
  const slot = fakeElementForId('openaiSlot-attribution');
  const initialDays = [day('2027-03-16', 10), day('2027-03-17', 20), day('2027-03-18', 30)];

  api.setProviderTab('openai');
  select.listeners.change = [];
  api.renderUsageDashboardSections(withDays(initialDays));
  assert.equal(select.value, '2027-03-18', 'initial load selects the latest day');

  select.value = '2027-03-16';
  select.listeners.change.forEach(listener => listener());
  assert.match(body.innerHTML, /10% on 2027-03-16/, 'choosing a day shows it');

  const writes = () => [details.writes, slot.writes, select.writes];
  const before = writes();
  api.renderUsageDashboardSections(withDays(initialDays));
  api.renderUsageDashboardSections(withDays([day('2027-03-16', 15), ...initialDays.slice(1)]));
  assert.deepEqual(writes(), before, 'an update never rebuilds the view or the Day control');
  assert.equal(select.value, '2027-03-16');
  assert.match(body.innerHTML, /15% on 2027-03-16/, 'the selected day shows its new data');

  api.renderUsageDashboardSections(withDays([...initialDays, day('2027-03-19', 40)]));
  assert.equal(select.value, '2027-03-16', 'a newer day does not steal the selection');
  assert.match(select.innerHTML, /2027-03-19/, 'the new day is offered');
  assert.equal(slot.writes, before[1], 'the control is updated in place');
  assert.equal(select.listeners.change.length, 1, 'listeners are not stacked');

  api.setProviderTab('overview');
  api.renderUsageDashboardSections(withoutAnalytics);
  api.setProviderTab('openai');
  api.renderUsageDashboardSections(withDays(initialDays));
  assert.equal(select.value, '2027-03-16', 'the selection survives leaving the tab');

  api.renderUsageDashboardSections(withDays(initialDays.slice(1)));
  assert.equal(select.value, '2027-03-18', 'a day that disappears falls back to the latest');

  // A picked day must still update when its new numbers render the same as the day shown before the pick.
  const share = (dateKey, percent) => ({
    dateKey,
    label: `label ${dateKey}`,
    breakdowns: [{ label: 'Surface', entries: [{ id: 'cli', label: 'Codex CLI', barPercent: percent, percentLabel: `${percent}%` }] }]
  });
  api.setProviderTab('overview');
  api.renderUsageDashboardSections(withoutAnalytics);
  api.setProviderTab('openai');
  api.renderUsageDashboardSections(withDays([share('2027-03-16', 75), share('2027-03-18', 100)]));
  select.value = '2027-03-18';
  select.listeners.change.forEach(listener => listener());
  api.renderUsageDashboardSections(withDays([share('2027-03-16', 75), share('2027-03-18', 100)]));
  select.value = '2027-03-16';
  select.listeners.change.forEach(listener => listener());
  assert.match(body.innerHTML, />75%</, 'choosing the earlier day shows it');
  api.renderUsageDashboardSections(withDays([share('2027-03-16', 100), share('2027-03-18', 100)]));
  assert.equal(select.value, '2027-03-16', 'the same day stays selected');
  assert.match(body.innerHTML, />100%</, 'the selected day shows its new numbers');

  const rangeOnly = buildOpenAiAnalyticsDashboard(
    { ...snapshot, dailyAttribution: undefined, rangeAttribution: snapshot.dailyAttribution[0].breakdowns },
    { codexEnabled: true }
  );
  api.renderUsageDashboardSections({ ...withAnalytics, openaiAnalytics: rangeOnly });
  assert.match(slot.innerHTML, /as reported by the provider/, 'range values are described as reported');
  assert.doesNotMatch(slot.innerHTML, /Daily|selected day/, 'no daily-share note without daily shares');

  console.log('smoke-openai-analytics: OK');
}

main();
