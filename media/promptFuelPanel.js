// Webview script for PromptFuel. Keep values interpolated into innerHTML escaped with esc()/escAttr().

(function() {
  var vscode = acquireVsCodeApi();
  var currentClaudeHistoryRange = '1M';
  var currentCodexHistoryRange = '1M';
  var currentCombinedHistoryRange = '1M';
  var lastUsageDetails = null;
  var lastUsageDashboardModel = null;
  var currentUsageProviderTab = 'overview';
  var historyTooltipPayloads = {};
  var historyTooltipIdCounter = 0;
  var modelTooltipIdCounter = 0;
  var usageTooltipIdCounter = 0;
  var modelColorAssignments = {};
  var modelColorAssignmentCounter = 0;
  var HISTORY_TOOLTIP_MODEL_LIMIT = 12;
  var historyTooltipEl = null;
  var historyTooltipAnchor = null;

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function escAttr(s) {
    return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function activateProviderTab(providerTab) {
    if (currentUsageProviderTab === providerTab) {
      return;
    }
    currentUsageProviderTab = providerTab;

    var tabs = Array.prototype.slice.call(document.querySelectorAll('.tab'));
    if (!tabs.length) {
      return;
    }

    tabs.forEach(function(t) {
      var tProvider = t.getAttribute('data-provider-tab');
      if (tProvider) {
        var active = tProvider === providerTab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', active ? 'true' : 'false');
      } else {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      }
    });

    Array.prototype.slice.call(document.querySelectorAll('.tab-panel')).forEach(function(panel) {
      panel.classList.toggle('active', panel.id === 'tab-usage');
    });

    if (lastUsageDashboardModel) {
      renderUsageDashboardSections(lastUsageDashboardModel);
    }
  }

  function setupTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.tab'));
    if (!tabs.length) {
      return;
    }

    tabs.forEach(function(tab) {
      tab.addEventListener('click', function() {
        var providerTab = tab.getAttribute('data-provider-tab');
        if (providerTab) {
          activateProviderTab(providerTab);
        }
      });
    });
  }

  function setUsageRefreshStatus(text) {
    var status = byId('usageRefreshStatus');
    if (status) {
      status.textContent = text;
    }
  }

  function requestUsageRefresh() {
    setUsageRefreshStatus('Refreshing usage…');
    setUsageLoading(true);
    vscode.postMessage({ command: 'refreshUsage' });
  }

  function setUsageLoading(isLoading) {
    var dashboard = document.querySelector('.usage-dashboard');
    if (!dashboard) {
      return;
    }
    if (isLoading) {
      dashboard.classList.add('loading');
    } else {
      dashboard.classList.remove('loading');
    }
  }

  function renderUsageDetails(details, providers) {
    openAiRendered = null;
    var el = byId('usageDetails');
    if (!el) {
      return;
    }

    if (!details) {
      el.innerHTML = '<div class="usage-empty">Details are unavailable.</div>';
      lastUsageDetails = null;
      return;
    }

    var detailsChanged = details !== lastUsageDetails;
    lastUsageDetails = details;
    resetHistoryTooltipPayloads();
    if (detailsChanged) {
      resetModelColorAssignments();
    }
    hideHistoryTooltip();

    el.innerHTML =
      renderUsageHistorySection(details, providers);

    bindHistoryRangeControls(details, providers);
    bindHistoryTooltipControls(el);
  }

  function renderTodayInHistory(cards) {
    if (!cards || !cards.length) { return ''; }
    var primaryCards = cards.filter(function(card) { return !isApiEstimateCard(card); });
    var apiCard = null;
    for (var i = 0; i < cards.length; i++) { if (isApiEstimateCard(cards[i])) { apiCard = cards[i]; break; } }
    if (!primaryCards.length && !apiCard) { return ''; }
    return '<div class="usage-today-inline">' +
      '<div class="usage-today-inline-label">Today</div>' +
      (primaryCards.length ? '<div class="usage-metric-grid">' + primaryCards.map(function(card) { return renderUsageMetricCard(card); }).join('') + '</div>' : '') +
      (apiCard ? renderApiEstimateStrip(apiCard) : '') +
    '</div>';
  }

  function renderUsageHistorySection(details, providers) {
    var aggregate = selectDashboardHistoryAggregate(details, providers);
    var aggregateBody = renderDashboardHistoryAggregateBody(aggregate);
    var gridClass = aggregate.provider === 'combined' ? 'usage-section-provider-grid combined' : 'usage-section-provider-grid';

    return '<section class="usage-dashboard-section">' +
      '<div class="usage-history-section-head">' +
        '<div>' +
          renderUsageSectionTitle('h3', 'usage-section-title', 'History') +
          '<p class="usage-section-copy">Range-controlled usage trends by provider.</p>' +
        '</div>' +
      '</div>' +
      '<div class="' + gridClass + '">' +
        '<section class="usage-section-provider-card' + (aggregate.provider === 'combined' ? ' combined-history' : '') + (aggregate.unavailable ? ' unavailable' : '') + '">' +
          '<div class="usage-section-provider-head">' +
            '<div class="usage-section-provider-title">' + esc(aggregate.label) + '</div>' +
          '</div>' +
          aggregateBody +
        '</section>' +
      '</div>' +
    '</section>';
  }

  function renderDashboardHistoryAggregateBody(aggregate) {
    var sourceSummaryHtml = renderHistorySourceSummary(aggregate.source, {
      extraClass: 'usage-data-source-footer',
      inlineStatus: true
    });
    var todayHtml = renderTodayInHistory(aggregate.todayCards);
    var unavailableReason = aggregate.unavailableReason || 'No selected provider history data is available yet.';
    var chartHtml = aggregate.unavailable
      ? renderProviderUnavailable('History unavailable', unavailableReason)
      : renderHistoryChart(aggregate.chart, aggregate.provider, aggregate.range) +
        (aggregate.showCombinedLegend ? renderCombinedHistoryLegend(aggregate.chart) : '') +
        renderActiveDaysLabel(aggregate.chart);
    var distributionHtml = aggregate.distribution && aggregate.distribution.available
      ? renderClaudeModelDistribution(aggregate.distribution, aggregate.source)
      : renderModelDistributionUnavailable(aggregate.distribution, aggregate.label, aggregate.source);
    var weekdayHtml = renderWeekdayActivityBreakdown(
      aggregate.chart && aggregate.chart.weekdayBreakdown,
      aggregate.chart && aggregate.chart.key,
      aggregate.chart && aggregate.chart.providerLabel,
      aggregate.chart && aggregate.chart.rangeLabel,
      aggregate.chart && aggregate.chart.source
    );
    var metricGridHtml = renderMetricGrid(aggregate.cards, aggregate.emptyCardsText);
    return todayHtml + chartHtml + metricGridHtml + distributionHtml + weekdayHtml + sourceSummaryHtml;
  }

  function selectDashboardHistoryAggregate(details, providers) {
    var selectedProviders = dashboardAggregateProviders(providers);
    if (!selectedProviders.length) {
      selectedProviders = inferDashboardAggregateProviders(details);
    }
    var includeClaude = selectedProviders.indexOf('claude') >= 0;
    var includeCodex = selectedProviders.indexOf('codex') >= 0;

    if (includeClaude && includeCodex) {
      if (historyChartHasAvailablePoints(details && details.combinedHistoryChart)) {
        return buildCombinedHistoryAggregate(details);
      }

      var claudeAvailable = historyChartHasAvailablePoints(details && details.historyChart);
      var codexAvailable = historyChartHasAvailablePoints(details && details.codexHistoryChart);
      if (claudeAvailable && !codexAvailable) {
        return buildProviderHistoryAggregate(details, 'claude', details && details.claudeHistorySectionLabel || 'Claude', 'combined', 'combined', currentCombinedHistoryRange);
      }
      if (codexAvailable && !claudeAvailable) {
        return buildProviderHistoryAggregate(details, 'codex', details && details.codexHistorySectionLabel || 'Codex', 'combined', 'combined', currentCombinedHistoryRange);
      }
      if (claudeAvailable && codexAvailable) {
        return buildCombinedHistoryAggregate(details);
      }
      return buildUnavailableHistoryAggregate(details, 'combined', details && details.combinedHistorySectionLabel || 'Claude + Codex');
    }

    if (includeCodex) {
      return buildProviderHistoryAggregate(details, 'codex');
    }
    return buildProviderHistoryAggregate(details, 'claude');
  }

  function buildCombinedHistoryAggregate(details) {
    var selectedCombinedChart = selectCombinedHistoryChartRange(details && details.combinedHistoryChart, currentCombinedHistoryRange);
    var selectedCombinedOneDayChart = selectCombinedHistoryChartRange(details && details.combinedHistoryChart, '1D');
    var unavailable = !selectedCombinedChart || !selectedCombinedChart.available;
    return {
      provider: 'combined',
      todayContext: 'combined',
      range: currentCombinedHistoryRange,
      label: details && details.combinedHistorySectionLabel || 'Claude + Codex',
      chart: selectedCombinedChart,
      todayCards: selectedCombinedOneDayChart && selectedCombinedOneDayChart.available
        ? selectCombinedHistoryMetricCardsRange(selectedCombinedOneDayChart, '1D')
        : [],
      cards: selectCombinedHistoryMetricCardsRange(selectedCombinedChart, currentCombinedHistoryRange),
      distribution: selectCombinedModelDistributionRange(details, selectedCombinedChart, currentCombinedHistoryRange),
      source: selectedCombinedChart && selectedCombinedChart.source,
      unavailable: unavailable,
      unavailableReason: selectedCombinedChart && selectedCombinedChart.unavailableReason || 'Combined history needs selected provider data.',
      emptyCardsText: 'No combined history cards available.',
      showCombinedLegend: true
    };
  }

  function buildProviderHistoryAggregate(details, provider, labelOverride, todayContextOverride, renderProviderOverride, rangeOverride) {
    var isCodex = provider === 'codex';
    var baseChart = isCodex ? details && details.codexHistoryChart : details && details.historyChart;
    var range = rangeOverride || (isCodex ? currentCodexHistoryRange : currentClaudeHistoryRange);
    var selectedChart = isCodex
      ? selectCodexHistoryChartRange(baseChart, range)
      : selectClaudeHistoryChartRange(baseChart, range);
    var selectedOneDayChart = isCodex
      ? selectCodexHistoryChartRange(baseChart, '1D')
      : selectClaudeHistoryChartRange(baseChart, '1D');
    var cards = isCodex
      ? selectCodexHistoryMetricCardsRange(baseChart, range)
      : selectClaudeHistoryMetricCardsRange(baseChart, range);
    var todayCards = selectedOneDayChart && selectedOneDayChart.available
      ? (isCodex
        ? selectCodexHistoryMetricCardsRange(baseChart, '1D')
        : selectClaudeHistoryMetricCardsRange(baseChart, '1D'))
      : [];
    var distribution = isCodex
      ? selectCodexModelDistributionRange(details && details.codexModelDistribution, baseChart, range)
      : selectClaudeModelDistributionRange(details && details.modelDistribution, baseChart, range);
    var label = labelOverride || (isCodex
      ? details && details.codexHistorySectionLabel || 'Codex'
      : details && details.claudeHistorySectionLabel || 'Claude');
    return {
      provider: renderProviderOverride || provider,
      todayContext: todayContextOverride || (isCodex ? 'codex' : 'claude'),
      range: range,
      label: label,
      chart: selectedChart,
      todayCards: todayCards,
      cards: cards,
      distribution: distribution,
      source: selectedChart && selectedChart.source,
      unavailable: !selectedChart || !selectedChart.available,
      unavailableReason: selectedChart && selectedChart.unavailableReason || 'No ' + label + ' history data is available yet.',
      emptyCardsText: 'No ' + label + ' history cards available.'
    };
  }

  function buildUnavailableHistoryAggregate(details, provider, label) {
    var fallbackChart = provider === 'codex' ? details && details.codexHistoryChart : details && details.historyChart;
    var fallbackDistribution = provider === 'codex' ? details && details.codexModelDistribution : details && details.modelDistribution;
    var reason = fallbackChart && fallbackChart.unavailableReason || 'No selected provider history data is available yet.';
    return {
      provider: provider,
      todayContext: provider === 'combined' ? 'combined' : provider,
      range: provider === 'codex' ? currentCodexHistoryRange : provider === 'combined' ? currentCombinedHistoryRange : currentClaudeHistoryRange,
      label: label,
      chart: fallbackChart,
      cards: [],
      distribution: fallbackDistribution,
      source: fallbackChart && fallbackChart.source,
      unavailable: true,
      unavailableReason: reason,
      emptyCardsText: 'No selected provider history cards available.'
    };
  }

  function historyChartHasAvailablePoints(chart) {
    return Boolean(chart && chart.available && chart.points && chart.points.length);
  }

  function inferDashboardAggregateProviders(details) {
    var inferred = [];
    if (details && details.historyChart) { inferred.push('claude'); }
    if (details && details.codexHistoryChart) { inferred.push('codex'); }
    return inferred;
  }

  function renderCombinedHistoryLegend(chart) {
    if (hasHistoryModelStacks(chart)) {
      return '';
    }
    return '<div class="usage-history-legend" aria-label="Combined history legend">' +
      '<span><span class="usage-history-legend-swatch claude"' + renderUsageNoteTooltipAttributes('Claude', 'Trusted completed-turn data') + '></span>Claude</span>' +
      '<span><span class="usage-history-legend-swatch codex"' + renderUsageNoteTooltipAttributes('Codex', 'Correlated day-bucket data; hatched') + '></span>Codex</span>' +
    '</div>';
  }

  function renderActiveDaysLabel(chart) {
    if (!chart || !chart.available || !chart.points || !chart.points.length) { return ''; }
    var activeBins = typeof chart.activeBinCount === 'number' ? chart.activeBinCount : countActiveHistoryDays(chart.points);
    var totalBins = chart.points.length;
    var unitLabel = chart.activeUnitLabel || 'days';
    var adj = unitLabel === 'weeks' ? 'weekly' : unitLabel === 'months' ? 'monthly' : 'daily';
    var percent = totalBins > 0 ? Math.round((activeBins / totalBins) * 100) : 0;
    return '<div class="usage-history-active-days">' +
      '<span class="usage-history-active-days-count">' + esc(activeBins + ' / ' + totalBins + ' active ' + unitLabel) + '</span>' +
      '<span class="usage-history-active-days-pct">' + esc(percent + '% of ' + adj + ' bins') + '</span>' +
    '</div>';
  }

  function isApiEstimateCard(card) {
    return Boolean(card && card.key && /ApiEquivalent$/.test(card.key));
  }

  function renderApiEstimateStrip(card) {
    if (!card) { return ''; }
    var unavailableClass = card.available ? '' : ' unavailable';
    var tooltip = card.detailTooltip || (card.source && (card.source.detail || card.source.unavailableReason)) || '';
    var tooltipAttrs = renderUsageNoteTooltipAttributes(card.label || 'API estimate', tooltip);
    var detail = card.detail || '';
    var detailLines = renderMetricDetailLines(card);
    var visibleDetail = detailLines || (detail ? esc(detail) : '');
    var parts = [esc(card.label || 'API estimate') + ': <span class="usage-api-estimate-value">' + esc(card.value || 'Unavailable') + '</span>'];
    if (visibleDetail) { parts.push(visibleDetail); }
    return '<div class="usage-api-estimate-strip' + unavailableClass + '"' + tooltipAttrs + '>' +
      parts.join(detailLines ? '<br>' : ' · ') +
    '</div>';
  }

  function renderMetricGrid(cards, emptyText) {
    if (!cards || !cards.length) {
      return '<div class="usage-empty">' + esc(emptyText || 'No cards available.') + '</div>';
    }
    var primaryCards = cards.filter(function(card) { return !isApiEstimateCard(card); });
    var apiCard = null;
    for (var i = 0; i < cards.length; i++) { if (isApiEstimateCard(cards[i])) { apiCard = cards[i]; break; } }
    var gridHtml = primaryCards.length
      ? '<div class="usage-metric-grid">' + primaryCards.map(function(card) { return renderUsageMetricCard(card); }).join('') + '</div>'
      : (apiCard ? '' : '<div class="usage-empty">' + esc(emptyText || 'No cards available.') + '</div>');
    return gridHtml + (apiCard ? renderApiEstimateStrip(apiCard) : '');
  }

  function renderSectionProviderGrid(providerCards, emptyText) {
    return providerCards && providerCards.length
      ? '<div class="usage-section-provider-grid">' + providerCards.join('') + '</div>'
      : '<div class="usage-empty">' + esc(emptyText || 'No provider data is available yet.') + '</div>';
  }

  function renderSectionProviderCard(label, source, body, unavailable) {
    return '<section class="usage-section-provider-card' + (unavailable ? ' unavailable' : '') + '">' +
      '<div class="usage-section-provider-head">' +
        '<div class="usage-section-provider-title">' + esc(label) + '</div>' +
      '</div>' +
      body +
    '</section>';
  }

  function renderHistoryUnavailable(chart, label) {
    var reason = (chart && chart.unavailableReason) || 'No ' + label + ' history data is available yet.';
    return '<div class="usage-history-chart unavailable">' +
      '<div class="usage-empty">' + esc(reason) + '</div>' +
    '</div>';
  }

  function renderModelDistributionUnavailable(distribution, label, tabSource) {
    var reason = (distribution && distribution.unavailableReason) || 'No ' + label + ' model distribution is available yet.';
    return '<div class="usage-model-distribution unavailable">' +
      '<div class="usage-empty">' + esc(reason) + '</div>' +
      renderModelDistributionSourceException(distribution && distribution.source, tabSource) +
    '</div>';
  }

  function renderWeekdayActivityBreakdown(breakdown, rangeKey, providerLabel, rangeLabel, source) {
    if (!breakdown || !breakdown.available || !breakdown.entries || !breakdown.entries.length) {
      return '';
    }
    var weekStartsOn = (lastUsageDashboardModel && typeof lastUsageDashboardModel.weekStartsOn === "number")
      ? lastUsageDashboardModel.weekStartsOn
      : 0;
    var providerKey = inferProviderKey(providerLabel);
    var chartContext = weekdayBreakdownChartContext(breakdown, providerLabel, source);
    var colorForModel = historyModelColorResolver(chartContext, providerKey);
    var entries = breakdown.entries;
    var maxTokens = entries.reduce(function(m, e) { return Math.max(m, e.totalTokens || 0); }, 0);

    var bars = '';
    var axisLabels = '';
    for (var i = 0; i < 7; i++) {
      var entry = entries[(weekStartsOn + i) % 7];
      if (!entry) { continue; }
      var empty = entry.totalTokens <= 0;
      var height = !empty && maxTokens > 0 ? Math.max(2, Math.round((entry.totalTokens / maxTokens) * 100)) : 2;

      var topModels = buildTooltipTopModels(entry.models, entry.totalTokens, colorForModel);

      var ariaText = entry.longLabel + ': ' + formatMetricNumber(entry.totalTokens) + ' tokens (' + (entry.percentLabel || '0%') + ')';
      if (entry.activeDays > 0) { ariaText += ', ' + entry.activeDays + ' active day' + (entry.activeDays === 1 ? '' : 's'); }
      var payload = {
        kind: 'weekdayBar',
        dayLabel: entry.longLabel,
        rangeKey: rangeKey || '',
        totalTokens: entry.totalTokens,
        percentLabel: entry.percentLabel || '0%',
        activity: entry.assistantMessages,
        activeDays: entry.activeDays,
        topModels: topModels,
        ariaLabel: ariaText
      };
      var tooltipId = registerHistoryTooltipPayload(payload);

      var fillHtml = renderWeekdayBarFill(entry, height, chartContext, providerKey);
      bars += '<div class="usage-history-bar' + (empty ? ' empty' : '') + '" tabindex="0" data-history-tip-id="' + escAttr(tooltipId) + '" aria-label="' + escAttr(ariaText) + '">' +
        fillHtml +
      '</div>';
      axisLabels += '<span>' + esc(entry.label) + '</span>';
    }

    return '<div class="usage-history-chart usage-weekday-breakdown">' +
      '<div class="usage-history-chart-head">' +
        '<div>' +
          renderHistoryChartTitle('Weekday distribution') +
          '<div class="usage-history-chart-meta">' + esc(rangeLabel || rangeKey || 'selected range') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="usage-history-bars" style="--history-bin-count:7" role="img" aria-label="Weekday distribution">' + bars + '</div>' +
      '<div class="usage-history-axis usage-weekday-axis">' + axisLabels + '</div>' +
    '</div>';
  }

  function renderWeekdayBarFill(entry, height, chart, providerKey) {
    var modelSegments = buildHistoryModelStackSegments(entry, chart, providerKey);
    if (modelSegments.length) {
      return renderHistoryModelStackFill(modelSegments, entry, height, providerKey);
    }
    return '<div class="usage-history-bar-fill" style="height:' + height + '%"></div>';
  }

  function weekdayBreakdownChartContext(breakdown, providerLabel, source) {
    return {
      points: breakdown && breakdown.entries ? breakdown.entries : [],
      providerLabel: providerLabel || '',
      source: source || null
    };
  }

  function renderUsageSectionTitle(tagName, className, title) {
    var tag = tagName === 'h4' ? 'h4' : 'h3';
    return '<' + tag + ' class="' + className + '"><span>' + esc(title) + '</span></' + tag + '>';
  }

  function renderUsageDetailsProviderSection(providers, source) {
    if (!providers) {
      return '';
    }
    return '<section class="usage-details-section">' +
      renderUsageSectionTitle('h4', 'usage-details-section-title', 'Provider Details') +
      '<p class="usage-details-section-copy">Current per-provider normalized snapshot details.</p>' +
      '<div class="usage-details-provider-list">' + providers + '</div>' +
    '</section>';
  }

  function renderHistoryChart(chart, provider, currentRange) {
    if (!chart) {
      return '<div class="usage-history-chart unavailable">' +
        '<div class="usage-empty">' + esc((provider === 'codex' ? 'Codex' : 'Claude') + ' history chart is unavailable.') + '</div>' +
      '</div>';
    }

    var unavailableClass = chart.available ? '' : ' unavailable';
    var ranges = chart.ranges && chart.ranges.length
      ? chart.ranges.filter(function(r) { return r && r.available; }).map(function(r) { return renderHistoryRange(r, chart.key || currentRange, provider); }).join('')
      : '';
    var metaText = [
      chart.rangeLabel || '1M / 30d',
      chart.granularityLabel || '',
      chart.limitation || '',
      chart.unavailableReason || ''
    ].filter(Boolean).join(' · ');

    return '<div class="usage-history-chart' + unavailableClass + '">' +
      '<div class="usage-history-chart-head">' +
        '<div>' +
          renderHistoryChartTitle(chart.title || 'Token trend') +
          '<div class="usage-history-chart-meta">' + esc(metaText) + '</div>' +
        '</div>' +
        '<div class="usage-history-ranges">' + ranges + '</div>' +
      '</div>' +
      renderHistoryBars(chart, provider) +
    '</div>';
  }

  function renderHistoryRange(range, activeRangeKey, provider) {
    var active = range && range.key === activeRangeKey;
    var unavailable = !range || !range.available;
    var cls = 'usage-history-range' + (active ? ' active' : '') + (unavailable ? ' unavailable' : '');
    var tooltipAttrs = unavailable ? renderUsageNoteTooltipAttributes(range && range.label ? range.label : 'Range', 'Unavailable in this slice') : '';
    var dataRange = range && range.key ? ' data-usage-history-range="' + esc(range.key) + '"' : '';
    var dataProvider = provider ? ' data-history-provider="' + esc(provider) + '"' : '';
    return '<span class="' + cls + '"' + dataRange + dataProvider + tooltipAttrs + '>' + esc(range && range.label ? range.label : 'Range') + '</span>';
  }

  function renderHistoryChartTitle(title) {
    return '<div class="usage-history-chart-title"><span>' + esc(title) + '</span></div>';
  }

  function buildHistoryPointTooltip(point) {
    var binLabel = point.binStartDateKey && point.binEndDateKey && point.binStartDateKey !== point.binEndDateKey
      ? point.binStartDateKey + ' to ' + point.binEndDateKey
      : point.dateKey || point.label || 'Unknown date';
    var models = (point.models || [])
      .slice()
      .sort(function(a, b) { return Number(b.totalTokens || 0) - Number(a.totalTokens || 0); })
      .slice(0, HISTORY_TOOLTIP_MODEL_LIMIT)
      .map(function(model) {
        var total = Number(point.totalTokens || 0);
        var percent = total > 0 ? Number(model.totalTokens || 0) / total : 0;
        return (model.label || model.model || 'Model') + ': ' +
          formatMetricNumber(model.totalTokens) + ' tokens (' + formatPercentLabel(percent) + ')';
      });

    var lines = [
      binLabel,
      'Total tokens: ' + formatMetricNumber(point.totalTokens),
      'Input tokens: ' + formatMetricNumber(point.inputTokens),
      'Output tokens: ' + formatMetricNumber(point.outputTokens),
      'Cache tokens: ' + formatMetricNumber(point.cacheTokens),
      'Cache write: ' + formatMetricNumber(point.cacheCreationTokens),
      'Cache read: ' + formatMetricNumber(point.cacheReadTokens),
      'Assistant messages: ' + formatMetricNumber(point.assistantMessages),
      'Source day buckets: ' + formatMetricNumber(point.sourcePointCount || 0)
    ];

    var providerLines = buildHistoryProviderTooltipLines(point);
    if (providerLines.length) {
      lines.push('Providers: ' + providerLines.join(' | '));
    }
    if (models.length) {
      lines.push('Top models: ' + models.join(' | '));
    } else {
      lines.push('Top models: none for this point');
    }

    return lines.join('\n');
  }

  function buildHistoryTooltipPayload(point, provider, chart) {
    var binLabel = point.binStartDateKey && point.binEndDateKey && point.binStartDateKey !== point.binEndDateKey
      ? point.binStartDateKey + ' to ' + point.binEndDateKey
      : point.dateKey || point.label || 'Unknown date';
    var total = Number(point.totalTokens || 0);
    var hasModelStack = buildHistoryModelStackSegments(point, chart, provider).length > 0;
    var colorForModel = historyModelColorResolver(chart, provider);
    var topModels = buildTooltipTopModels(point.models, total, colorForModel);
    var providerRows = (point.providerSegments || [])
      .filter(function(segment) { return segment && Number(segment.totalTokens || 0) > 0; })
      .map(function(segment) {
        var label = segment.label || (segment.provider === 'codex' ? 'Codex' : 'Claude');
        return {
          provider: segment.provider === 'codex' ? 'codex' : 'claude',
          label: label,
          tokens: Number(segment.totalTokens || 0),
          activityLabel: segment.provider === 'codex' ? 'turns' : 'messages',
          activity: Number(segment.assistantMessages || 0)
        };
      });

    return {
      provider: provider || 'claude',
      binLabel: binLabel,
      totalTokens: total,
      activityLabel: provider === 'codex' ? 'Correlated turns' : provider === 'combined' ? 'Messages / turns' : 'Assistant messages',
      activity: Number(point.assistantMessages || 0),
      sourceText: buildHistoryTooltipSourceText(provider, chart && chart.source),
      providerRows: providerRows,
      showProviderSwatches: provider === 'combined' && hasModelStack ? false : true,
      topModels: topModels,
      ariaLabel: buildHistoryPointTooltip(point).replace(/\s+/g, ' ')
    };
  }

  function buildTooltipTopModels(models, total, colorForModel) {
    return (models || [])
      .filter(function(model) { return model && Number(model.totalTokens || 0) > 0; })
      .slice()
      .sort(function(a, b) { return Number(b.totalTokens || 0) - Number(a.totalTokens || 0); })
      .slice(0, HISTORY_TOOLTIP_MODEL_LIMIT)
      .map(function(model, index) {
        var modelTokens = Number(model.totalTokens || 0);
        return {
          label: model.label || model.model || 'Model',
          tokens: modelTokens,
          percentLabel: total > 0 ? formatPercentLabel(modelTokens / total) : '0%',
          messages: Number(model.assistantMessages || 0),
          color: colorForModel(model, index)
        };
      });
  }

  function buildHistoryTooltipSourceText(provider, source) {
    if (provider === 'combined') { return 'Claude trusted usage + Codex correlated usage'; }
    if (provider === 'codex') { return 'Codex correlated usage'; }
    if (provider === 'claude') { return 'Claude trusted usage'; }
    return source && source.label ? source.label : 'Usage history';
  }

  function resetHistoryTooltipPayloads() {
    historyTooltipPayloads = {};
    historyTooltipIdCounter = 0;
    modelTooltipIdCounter = 0;
    usageTooltipIdCounter = 0;
  }

  function resetModelColorAssignments() {
    modelColorAssignments = {};
    modelColorAssignmentCounter = 0;
  }

  function registerHistoryTooltipPayload(payload) {
    historyTooltipIdCounter += 1;
    var id = 'history-tip-' + historyTooltipIdCounter;
    historyTooltipPayloads[id] = payload;
    return id;
  }

  function registerModelTooltipPayload(payload) {
    modelTooltipIdCounter += 1;
    var id = 'model-tip-' + modelTooltipIdCounter;
    payload.kind = 'modelDistribution';
    historyTooltipPayloads[id] = payload;
    return id;
  }

  function registerUsageTooltipPayload(payload) {
    usageTooltipIdCounter += 1;
    var id = 'usage-tip-' + usageTooltipIdCounter;
    payload.kind = 'usageNote';
    historyTooltipPayloads[id] = payload;
    return id;
  }

  function buildHistoryProviderTooltipLines(point) {
    return (point.providerSegments || [])
      .filter(function(segment) { return segment && Number(segment.totalTokens || 0) > 0; })
      .map(function(segment) {
        var label = segment.label || (segment.provider === 'codex' ? 'Codex' : 'Claude');
        var suffix = segment.provider === 'codex' ? ' correlated' : ' trusted';
        return label + ': ' + formatMetricNumber(segment.totalTokens) + ' tokens' + suffix;
      });
  }

  function buildModelDistributionTooltipPayload(distribution, segment, index) {
    var providerLabel = modelDistributionProviderLabel(distribution, segment);
    var activityLabel = ((segment && segment.provider === 'codex') || providerLabel === 'Codex') ? 'Correlated turns' : 'Assistant messages';
    var label = segment.label || segment.model || 'Model';
    var costLabel = formatModelDistributionCost(segment);
    var rateLabel = formatModelDistributionRate(segment);
    var colorProvider = inferProviderKey(providerLabel);
    var payload = {
      label: label,
      model: segment.model || label,
      providerLabel: providerLabel,
      rangeLabel: distribution.rangeLabel || 'Selected range',
      totalTokens: Number(segment.totalTokens || 0),
      percentLabel: segment.percentLabel || formatPercentLabel(segment.percent || 0),
      costLabel: costLabel,
      rateLabel: rateLabel,
      activityLabel: activityLabel,
      activity: Number(segment.assistantMessages || 0),
      color: modelColorFor(segment, colorProvider)
    };
    payload.ariaLabel = buildModelDistributionAriaLabel(payload);
    return payload;
  }

  function modelDistributionProviderLabel(distribution, segment) {
    if (segment && segment.providerLabel) { return segment.providerLabel; }
    if (segment && segment.provider === 'codex') { return 'Codex'; }
    if (segment && segment.provider === 'claude') { return 'Claude'; }
    if (distribution && distribution.providerLabel) { return distribution.providerLabel; }
    var label = String((segment && (segment.label || segment.model)) || '');
    if (label.indexOf('Claude ') === 0) { return 'Claude'; }
    if (label.indexOf('Codex ') === 0) { return 'Codex'; }
    var confidence = distribution && distribution.source && distribution.source.confidence;
    if (confidence === 'trustedCompletedTurnUsage') { return 'Claude'; }
    if (confidence === 'correlatedDayBucket') { return 'Codex'; }
    return '';
  }

  function formatUsdRate(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) { return ''; }
    var decimals = Math.round(n) === n ? 0 : n >= 0.1 ? 2 : 3;
    var text = n.toFixed(decimals);
    return '$' + addThousandsSeparators(text);
  }

  function formatModelDistributionRate(segment) {
    var input = formatUsdRate(segment && segment.inputRatePerMillionUsd);
    var output = formatUsdRate(segment && segment.outputRatePerMillionUsd);
    if (!input || !output) { return '—'; }
    return input + ' in / ' + output + ' out';
  }

  function formatModelDistributionCost(segment) {
    var n = Number(segment && segment.apiEquivalentCostUsd);
    return isFinite(n) && n > 0 ? formatMetricUsd(n) : '—';
  }

  function buildModelDistributionAriaLabel(payload) {
    var parts = [
      payload.providerLabel ? payload.providerLabel + ' model' : 'Model',
      payload.label,
      formatMetricNumber(payload.totalTokens) + ' tokens',
      payload.percentLabel,
      payload.costLabel && payload.costLabel !== '—' ? 'estimated API cost ' + payload.costLabel : '',
      payload.rateLabel && payload.rateLabel !== '—' ? 'rate ' + payload.rateLabel : '',
      formatMetricNumber(payload.activity) + ' ' + payload.activityLabel
    ];
    return parts.filter(Boolean).join(', ');
  }

  function renderHistoryBars(chart, provider) {
    var label = chart.ariaLabel || 'Token trend chart';
    if (!chart.available || !chart.points || !chart.points.length) {
      return '<div class="usage-empty">' + esc(chart.unavailableReason || 'No history points are available for this range.') + '</div>';
    }

    var max = chart.maxTotalTokens || 0;
    var bars = chart.points.map(function(point) {
      var empty = Boolean(point.isEmpty || (Number(point.totalTokens || 0) <= 0 && Number(point.assistantMessages || 0) <= 0));
      var height = max > 0 ? Math.max(2, Math.round((point.totalTokens / max) * 100)) : 3;
      var payload = buildHistoryTooltipPayload(point, provider, chart);
      var tooltipId = registerHistoryTooltipPayload(payload);
      var fillHtml = renderHistoryBarFill(point, height, chart, provider);
      return '<div class="usage-history-bar' + (empty ? ' empty' : '') + '" tabindex="0" data-history-tip-id="' + escAttr(tooltipId) + '" aria-label="' + escAttr(payload.ariaLabel) + '">' +
        fillHtml +
      '</div>';
    }).join('');

    var first = chart.points[0] ? chart.points[0].label : '';
    var last = chart.points[chart.points.length - 1] ? chart.points[chart.points.length - 1].label : '';
    var count = Math.max(1, chart.points.length);
    var axis = chart.axisLabel || chart.granularityLabel || '';

    return '<div class="usage-history-bars" style="--history-bin-count:' + esc(count) + '" role="img" aria-label="' + esc(label) + '">' + bars + '</div>' +
      '<div class="usage-history-axis"><span>' + esc(first) + '</span><span>' + esc(axis) + '</span><span>' + esc(last) + '</span></div>';
  }

  function renderHistoryBarFill(point, height, chart, provider) {
    var modelSegments = buildHistoryModelStackSegments(point, chart, provider);
    if (modelSegments.length) {
      return renderHistoryModelStackFill(modelSegments, point, height, provider);
    }
    if (provider === 'combined') {
      return renderCombinedHistoryBarFill(point, height);
    }
    return '<div class="usage-history-bar-fill" style="height:' + height + '%"></div>';
  }

  function hasHistoryModelStacks(chart, provider) {
    return Boolean(chart && chart.available && (chart.points || []).some(function(point) {
      return buildHistoryModelStackSegments(point, chart, provider).length > 0;
    }));
  }

  function renderHistoryModelStackFill(segments, point, height, provider) {
    var total = Number(point.totalTokens || 0);
    if (total <= 0 || !segments.length) {
      return '<div class="usage-history-bar-fill" style="height:' + height + '%"></div>';
    }
    var segmentHtml = segments.map(function(segment) {
      var percent = Math.max(0, Math.min(100, (Number(segment.totalTokens || 0) / total) * 100));
      var label = segment.label || segment.model || 'Model';
      return '<div class="usage-history-bar-segment model" style="height:' + percent + '%;background-color:' + escAttr(segment.color) + '" aria-label="' + escAttr(label + ' ' + formatMetricNumber(segment.totalTokens) + ' tokens') + '"></div>';
    }).join('');
    return '<div class="usage-history-bar-fill stacked" style="height:' + height + '%">' + segmentHtml + '</div>';
  }

  function buildHistoryModelStackSegments(point, chart, provider) {
    var total = Number(point && point.totalTokens || 0);
    var models = (point && point.models || []).filter(function(model) {
      return model && Number(model.totalTokens || 0) > 0;
    });
    if (total <= 0 || !models.length) { return []; }

    var modelTotal = models.reduce(function(sum, model) { return sum + Number(model.totalTokens || 0); }, 0);
    if (Math.abs(modelTotal - total) > Math.max(1, total * 0.01)) { return []; }

    var palette = historyModelPalette(chart, provider);
    var segmentsByKey = {};
    models.forEach(function(model) {
      var key = historyModelKey(model, providerFromChartContext(chart, provider));
      var paletteEntry = palette.byModel[key] || palette.other;
      if (!paletteEntry) { return; }
      var segmentKey = paletteEntry.key || paletteEntry.model;
      if (!segmentsByKey[segmentKey]) {
        segmentsByKey[segmentKey] = {
          label: paletteEntry.label,
          model: paletteEntry.model,
          totalTokens: 0,
          index: paletteEntry.index,
          color: paletteEntry.color
        };
      }
      segmentsByKey[segmentKey].totalTokens += Number(model.totalTokens || 0);
    });

    return Object.keys(segmentsByKey)
      .map(function(key) { return segmentsByKey[key]; })
      .filter(function(segment) { return segment.totalTokens > 0; })
      .sort(function(a, b) { return a.index - b.index; });
  }

  function historyModelColorResolver(chart, provider) {
    var palette = historyModelPalette(chart, provider);
    var fallbackProvider = providerFromChartContext(chart, provider);
    return function(model, fallbackIndex) {
      var entry = palette.byModel[historyModelKey(model, fallbackProvider)] || palette.other;
      return entry ? entry.color : modelColorFor(model, fallbackProvider);
    };
  }

  function historyModelPalette(chart, provider) {
    var points = chart && chart.points ? chart.points : [];
    var aggregate = chart && chart.source && chart.source.confidence === 'mixedDayBucket'
      ? aggregateCombinedModelDistribution(points)
      : aggregateModelDistribution(points);
    var byModel = {};
    var other;
    var fallbackProvider = providerFromChartContext(chart, provider);

    aggregate.forEach(function(entry, index) {
      var key = historyModelKey(entry, fallbackProvider);
      var paletteEntry = {
        label: entry.label || entry.model || 'Model',
        model: entry.model || entry.label || 'Model',
        key: key,
        index: index,
        color: modelColorFor(entry, fallbackProvider)
      };
      byModel[key] = paletteEntry;
      if (paletteEntry.model === 'Other' || paletteEntry.label === 'Other') {
        other = paletteEntry;
      }
    });

    return { byModel: byModel, other: other };
  }

  function historyModelKey(model, fallbackProvider) {
    return modelColorKey(model, fallbackProvider);
  }

  function renderCombinedHistoryBarFill(point, height) {
    var total = Number(point.totalTokens || 0);
    var segments = (point.providerSegments || []).filter(function(segment) {
      return segment && Number(segment.totalTokens || 0) > 0;
    });
    if (total <= 0 || !segments.length) {
      return '<div class="usage-history-bar-fill" style="height:' + height + '%"></div>';
    }
    var segmentHtml = segments.map(function(segment) {
      var percent = Math.max(0, Math.min(100, (Number(segment.totalTokens || 0) / total) * 100));
      var providerClass = segment.provider === 'codex' ? ' codex' : ' claude';
      var label = segment.label || (segment.provider === 'codex' ? 'Codex' : 'Claude');
      return '<div class="usage-history-bar-segment' + providerClass + '" style="height:' + percent + '%" aria-label="' + esc(label + ' ' + formatMetricNumber(segment.totalTokens) + ' tokens') + '"></div>';
    }).join('');
    return '<div class="usage-history-bar-fill combined" style="height:' + height + '%">' + segmentHtml + '</div>';
  }

  var SOURCE_CHIP_CONFIG = {
    trustedCompletedTurnUsage: { cls: 'trusted', fullLabel: 'Trusted', compactLabel: 'Trusted' },
    correlatedDayBucket: { cls: 'correlated', fullLabel: 'Correlated', compactLabel: 'Corr.' },
    mixedDayBucket: { cls: 'mixed', fullLabel: 'Mixed', compactLabel: 'Mixed' },
    quotaState: { cls: 'quota', fullLabel: 'Quota state', compactLabel: 'Quota' },
    snapshotOnly: { cls: 'snapshot', fullLabel: 'Snapshot', compactLabel: 'Snap.' },
    apiEquivalentEstimate: { cls: 'estimate', fullLabel: 'Estimate', compactLabel: 'Est.' },
    unavailable: { cls: 'unavailable', fullLabel: 'Unavailable', compactLabel: 'N/A' }
  };

  function renderHistorySourceSummary(source, options) {
    if (!source) { return ''; }
    var cfg = SOURCE_CHIP_CONFIG[source.confidence];
    if (!cfg) { return ''; }
    var opts = options || {};
    var heading = opts.heading === undefined ? 'Data source' : opts.heading;
    var extraClass = opts.extraClass ? ' ' + opts.extraClass : '';
    var inlineStatus = !!opts.inlineStatus;
    var headingHtml = '';
    var statusHtml = '';
    if (heading) {
      var headingText = inlineStatus ? heading + ' · ' + cfg.fullLabel : heading;
      headingHtml = '<h4 class="usage-section-title usage-data-source-title"><span>' + esc(headingText) + '</span></h4>';
    }
    if (!inlineStatus) {
      statusHtml = '<p class="usage-section-copy usage-data-source-status">' + esc(cfg.fullLabel) + '</p>';
    }
    return '<div class="usage-data-source usage-data-source-' + esc(cfg.cls) + extraClass + '">' +
      headingHtml +
      statusHtml +
      (source.label ? '<p class="usage-section-copy usage-data-source-summary">' + esc(source.label) + '</p>' : '') +
      (source.detail ? '<p class="usage-section-copy usage-data-source-detail">' + esc(source.detail) + '</p>' : '') +
      (source.unavailableReason ? '<p class="usage-section-copy usage-data-source-reason">' + esc(source.unavailableReason) + '</p>' : '') +
    '</div>';
  }

  function renderModelDistributionSourceException(distributionSource, tabSource) {
    if (!distributionSource || !tabSource) { return ''; }
    if (distributionSource.confidence === tabSource.confidence) { return ''; }
    return renderHistorySourceSummary(distributionSource, {
      heading: 'Model distribution source',
      extraClass: 'usage-data-source-exception'
    });
  }

  function renderUsageNoteTooltipAttributes(title, body) {
    if (!body) { return ''; }
    var cleanTitle = title || 'Usage detail';
    var cleanBody = String(body);
    var id = registerUsageTooltipPayload({
      title: cleanTitle,
      body: cleanBody,
      ariaLabel: cleanTitle + ': ' + cleanBody
    });
    return ' tabindex="0" data-usage-tip-id="' + escAttr(id) + '" aria-label="' + escAttr(cleanTitle + ': ' + cleanBody) + '"';
  }

  function renderClaudeModelDistribution(distribution, tabSource) {
    if (!distribution) { return ''; }
    if (!distribution.available || !distribution.segments || !distribution.segments.length) {
      return '<div class="usage-model-distribution unavailable">' +
        '<div class="usage-empty">' + esc(distribution.unavailableReason || 'Model distribution is unavailable.') + '</div>' +
        renderModelDistributionSourceException(distribution.source, tabSource) +
      '</div>';
    }
    var metaText = [
      distribution.rangeLabel || '1M / 30d',
      formatMetricNumber(distribution.totalTokens) + ' total tokens'
    ].filter(Boolean).join(' · ');

    return '<div class="usage-model-distribution">' +
      '<div class="usage-model-distribution-head">' +
        '<div>' +
          renderHistoryChartTitle(distribution.title || 'Model distribution') +
          '<div class="usage-model-distribution-meta">' + esc(metaText) + '</div>' +
        '</div>' +
      '</div>' +
      renderModelDistributionSourceException(distribution.source, tabSource) +
      '<div class="usage-model-distribution-body">' +
        renderModelDistributionDonut(distribution) +
        renderModelDistributionLegend(distribution) +
      '</div>' +
    '</div>';
  }

  function renderModelDistributionDonut(distribution) {
    return '<div class="usage-model-donut">' +
      renderModelDistributionDonutSvg(distribution) +
      '<div class="usage-model-donut-core">' +
        '<div class="usage-model-donut-total">' + esc(formatMetricNumber(distribution.totalTokens)) + '</div>' +
        '<div class="usage-model-donut-label">total</div>' +
      '</div>' +
    '</div>';
  }

  function renderModelDistributionDonutSvg(distribution) {
    var segments = distribution.segments || [];
    if (!segments.length) { return ''; }

    var radius = 46;
    var circumference = 2 * Math.PI * radius;
    var offset = 0;

    var circles = segments.map(function(segment, index) {
      var percent = Math.max(0, Number(segment.percent || 0));
      var dashLength = Math.max(0, percent * circumference);
      var gapLength = Math.max(0, circumference - dashLength);
      var payload = buildModelDistributionTooltipPayload(distribution, segment, index);
      var color = payload.color;
      var tooltipId = registerModelTooltipPayload(payload);

      var circle = '<circle class="usage-model-donut-segment" ' +
        'cx="56" cy="56" r="' + radius + '" ' +
        'tabindex="0" focusable="true" data-model-tip-id="' + escAttr(tooltipId) + '" ' +
        'aria-label="' + escAttr(payload.ariaLabel) + '" ' +
        'stroke="' + color + '" stroke-width="20" ' +
        'stroke-dasharray="' + dashLength.toFixed(3) + ' ' + gapLength.toFixed(3) + '" ' +
        'stroke-dashoffset="' + (-offset).toFixed(3) + '"></circle>';

      offset += dashLength;
      return circle;
    }).join('');

    return '<svg class="usage-model-donut-svg" viewBox="0 0 112 112" role="img" aria-label="' +
      esc(distribution.title || 'Model distribution') + '">' +
      '<circle class="usage-model-donut-segment" cx="56" cy="56" r="' + radius + '" stroke="rgba(127,127,127,.18)" stroke-width="20"></circle>' +
      circles +
    '</svg>';
  }

  function renderModelDistributionLegend(distribution) {
    var header = '<div class="usage-model-row usage-model-row-head" aria-hidden="true">' +
      '<span>Provider</span> ' +
      '<span>Model</span> ' +
      '<span>Tokens</span> ' +
      '<span>Share</span> ' +
      '<span>Est. API Cost</span> ' +
      '<span>Rate / 1M</span>' +
    '</div>';
    var rows = (distribution.segments || []).map(function(segment, index) {
      var payload = buildModelDistributionTooltipPayload(distribution, segment, index);
      var color = payload.color;
      var tooltipId = registerModelTooltipPayload(payload);
      var providerLabel = modelDistributionProviderLabel(distribution, segment) || '—';
      return '<div class="usage-model-row" tabindex="0" data-model-tip-id="' + escAttr(tooltipId) + '" aria-label="' + escAttr(payload.ariaLabel) + '">' +
        '<span class="usage-model-provider">' + esc(providerLabel) + '</span> ' +
        '<span class="usage-model-name"><span class="usage-model-swatch" style="background:' + color + '"></span><span class="usage-model-name-text">' + esc(segment.label || 'Model') + '</span></span>' +
        '<span class="usage-model-value">' + esc(formatMetricNumber(segment.totalTokens)) + '</span>' +
        '<span class="usage-model-percent">' + esc(segment.percentLabel || '') + '</span>' +
        '<span class="usage-model-cost">' + esc(payload.costLabel || '—') + '</span>' +
        '<span class="usage-model-rate">' + esc(payload.rateLabel || '—') + '</span>' +
      '</div>';
    }).join('');
    return '<div class="usage-model-legend" role="table" aria-label="Model distribution details">' + header + rows + '</div>';
  }

  function modelColorFor(model, fallbackProvider) {
    var key = modelColorKey(model, fallbackProvider);
    if (!modelColorAssignments[key]) {
      modelColorAssignments[key] = modelSeriesColor(modelColorAssignmentCounter);
      modelColorAssignmentCounter += 1;
    }
    return modelColorAssignments[key];
  }

  function modelColorKey(model, fallbackProvider) {
    var provider = modelColorProvider(model, fallbackProvider);
    var name = modelColorName(model);
    return provider + '\0' + name;
  }

  function modelColorProvider(model, fallbackProvider) {
    var provider = normalizeModelColorPart(model && model.provider);
    if (!provider && fallbackProvider !== 'combined') {
      provider = normalizeModelColorPart(fallbackProvider);
    }
    if (!provider) {
      provider = inferProviderKey(model && (model.providerLabel || model.label || model.model));
    }
    return provider;
  }

  function modelColorName(model) {
    var raw = model && (model.model || model.pricingModel || model.label) || 'unknown';
    var name = String(raw).replace(/^(claude|codex)\s*[-:]\s*/i, '');
    return normalizeModelColorPart(name) || 'unknown';
  }

  function normalizeModelColorPart(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  function providerFromChartContext(chart, provider) {
    var normalizedProvider = normalizeModelColorPart(provider);
    if (normalizedProvider === 'claude' || normalizedProvider === 'codex') {
      return normalizedProvider;
    }
    if (chart && chart.providerLabel) {
      return inferProviderKey(chart.providerLabel);
    }
    return '';
  }

  function inferProviderKey(value) {
    var text = normalizeModelColorPart(value);
    if (text.indexOf('codex') >= 0) { return 'codex'; }
    if (text.indexOf('claude') >= 0) { return 'claude'; }
    return '';
  }

  function modelSeriesColor(index) {
    var colors = [
      'var(--vscode-charts-blue,#4f8fd6)',
      'var(--vscode-charts-yellow,#c79538)',
      'var(--vscode-charts-purple,#9b7bd3)',
      'var(--vscode-charts-orange,#c77737)',
      '#3aa99f',
      '#c96f8a',
      '#2f9ec2',
      '#8da653',
      '#6f83d8',
      '#a87854',
      '#7f9bb3',
      '#b76ac4'
    ];
    return colors[index % colors.length];
  }

  function bindHistoryTooltipControls(root) {
    if (!root || root.__historyTooltipBound) { return; }
    root.__historyTooltipBound = true;
    root.addEventListener('mouseover', function(event) {
      var target = closestHistoryTooltipTarget(event.target);
      if (!target) { return; }
      if (event.relatedTarget && target.contains(event.relatedTarget)) { return; }
      showHistoryTooltip(target);
    });
    root.addEventListener('mouseout', function(event) {
      var target = closestHistoryTooltipTarget(event.target);
      if (!target) { return; }
      if (event.relatedTarget && target.contains(event.relatedTarget)) { return; }
      hideHistoryTooltip();
    });
    root.addEventListener('focusin', function(event) {
      var target = closestHistoryTooltipTarget(event.target);
      if (target) { showHistoryTooltip(target); }
    });
    root.addEventListener('focusout', function(event) {
      var target = closestHistoryTooltipTarget(event.target);
      if (target) { hideHistoryTooltip(); }
    });
    root.addEventListener('keydown', function(event) {
      if (event.key === 'Escape') { hideHistoryTooltip(); }
    });
    if (!window.__historyTooltipWindowBound) {
      window.__historyTooltipWindowBound = true;
      window.addEventListener('resize', positionHistoryTooltip);
      window.addEventListener('scroll', positionHistoryTooltip, true);
    }
  }

  function closestHistoryTooltipTarget(target) {
    while (target && target !== document) {
      if (tooltipPayloadIdFromTarget(target)) {
        return target;
      }
      target = target.parentElement;
    }
    return null;
  }

  function tooltipPayloadIdFromTarget(target) {
    if (!target || !target.getAttribute) { return ''; }
    return target.getAttribute('data-history-tip-id') ||
      target.getAttribute('data-model-tip-id') ||
      target.getAttribute('data-usage-tip-id') ||
      '';
  }

  function ensureHistoryTooltip() {
    if (historyTooltipEl) { return historyTooltipEl; }
    historyTooltipEl = document.createElement('div');
    historyTooltipEl.id = 'pf-history-chart-tip';
    historyTooltipEl.className = 'ab-tip hidden';
    historyTooltipEl.setAttribute('role', 'tooltip');
    document.body.appendChild(historyTooltipEl);
    return historyTooltipEl;
  }

  function showHistoryTooltip(anchor) {
    var id = tooltipPayloadIdFromTarget(anchor);
    var payload = id ? historyTooltipPayloads[id] : null;
    if (!payload) { hideHistoryTooltip(); return; }
    var tip = ensureHistoryTooltip();
    if (historyTooltipAnchor && historyTooltipAnchor !== anchor && historyTooltipAnchor.removeAttribute) {
      historyTooltipAnchor.removeAttribute('aria-describedby');
    }
    historyTooltipAnchor = anchor;
    anchor.setAttribute('aria-describedby', tip.id);
    renderHistoryTooltipContent(tip, payload);
    tip.className = 'ab-tip';
    positionHistoryTooltip();
  }

  function hideHistoryTooltip() {
    if (historyTooltipAnchor && historyTooltipAnchor.removeAttribute) {
      historyTooltipAnchor.removeAttribute('aria-describedby');
    }
    historyTooltipAnchor = null;
    if (historyTooltipEl) { historyTooltipEl.className = 'ab-tip hidden'; }
  }

  function renderHistoryTooltipContent(tip, payload) {
    while (tip.firstChild) { tip.removeChild(tip.firstChild); }

    if (payload.kind === 'modelDistribution') {
      renderModelDistributionTooltipContent(tip, payload);
      return;
    }
    if (payload.kind === 'usageNote') {
      renderUsageNoteTooltipContent(tip, payload);
      return;
    }
    if (payload.kind === 'weekdayBar') {
      renderWeekdayBarTooltipContent(tip, payload);
      return;
    }

    appendHistoryTooltipHeader(tip, payload.binLabel || 'Usage bin', payload.sourceText);
    appendHistoryTooltipStats(tip, [
      { label: 'Total tokens', value: formatMetricNumber(payload.totalTokens) },
      { label: payload.activityLabel || 'Activity', value: formatMetricNumber(payload.activity) }
    ]);

    if (payload.provider === 'combined' && payload.providerRows && payload.providerRows.length) {
      var providerList = document.createElement('div');
      providerList.className = 'ab-tip-list';
      appendHistoryTooltipListTitle(providerList, 'Providers');
      payload.providerRows.forEach(function(row) {
        var item = document.createElement('div');
        var providerClass = row.provider === 'codex' ? 'codex' : 'claude';
        item.className = 'ab-tip-provider-row' + (payload.showProviderSwatches === false ? '' : ' ' + providerClass);
        var label = document.createElement('span');
        label.textContent = row.label;
        var value = document.createElement('span');
        value.textContent = formatMetricNumber(row.tokens) + ' tokens - ' + formatMetricNumber(row.activity) + ' ' + row.activityLabel;
        item.appendChild(label);
        item.appendChild(value);
        providerList.appendChild(item);
      });
      tip.appendChild(providerList);
    }

    appendHistoryTooltipModelList(tip, 'Top models', payload.topModels, 'No model activity in this bin');
  }

  function renderUsageNoteTooltipContent(tip, payload) {
    var header = document.createElement('div');
    header.className = 'ab-tip-head';
    var title = document.createElement('div');
    title.className = 'ab-tip-title';
    title.textContent = payload.title || 'Usage detail';
    header.appendChild(title);
    tip.appendChild(header);

    var body = document.createElement('div');
    body.className = 'ab-tip-note';
    body.textContent = payload.body || '';
    tip.appendChild(body);
  }

  function renderWeekdayBarTooltipContent(tip, payload) {
    appendHistoryTooltipHeader(tip, payload.dayLabel || 'Weekday', payload.rangeKey);
    var rows = [
      { label: 'Total tokens', value: formatMetricNumber(payload.totalTokens) },
      { label: 'Share', value: payload.percentLabel || '0%' }
    ];
    if (payload.activeDays > 0) {
      rows.push({ label: 'Active days', value: String(payload.activeDays) });
    }
    if (payload.activity > 0) {
      rows.push({ label: 'Messages / turns', value: formatMetricNumber(payload.activity) });
    }
    appendHistoryTooltipStats(tip, rows);
    appendHistoryTooltipModelList(tip, 'Top models', payload.topModels, 'No model activity for this weekday');
  }

  function renderModelDistributionTooltipContent(tip, payload) {
    appendHistoryTooltipHeader(tip, payload.label || 'Model', [payload.providerLabel || 'Model distribution', payload.rangeLabel].filter(Boolean).join(' - '));
    appendHistoryTooltipStats(tip, [
      { label: 'Total tokens', value: formatMetricNumber(payload.totalTokens) },
      { label: 'Share', value: payload.percentLabel || '0%' },
      { label: 'Est. API cost', value: payload.costLabel || '?' },
      { label: 'Rate / 1M', value: payload.rateLabel || '?' },
      { label: payload.activityLabel || 'Activity', value: formatMetricNumber(payload.activity) }
    ]);
    appendHistoryTooltipModelList(tip, 'Series', [{
      label: payload.providerLabel ? payload.providerLabel + ' - ' + payload.model : payload.model,
      color: payload.color,
      valueText: payload.percentLabel || '0%'
    }], '');
  }

  function appendHistoryTooltipHeader(tip, titleText, sourceText) {
    var header = document.createElement('div');
    header.className = 'ab-tip-head';
    var title = document.createElement('div');
    title.className = 'ab-tip-title';
    title.textContent = titleText || 'Usage detail';
    header.appendChild(title);
    if (sourceText) {
      var source = document.createElement('div');
      source.className = 'ab-tip-source';
      source.textContent = sourceText;
      header.appendChild(source);
    }
    tip.appendChild(header);
  }

  function appendHistoryTooltipStats(tip, rows) {
    if (!rows || !rows.length) { return; }
    var stats = document.createElement('div');
    stats.className = 'ab-tip-stats';
    rows.forEach(function(row) {
      if (!row || !row.label) { return; }
      appendHistoryTooltipStat(stats, row.label, row.value || '');
    });
    tip.appendChild(stats);
  }

  function appendHistoryTooltipModelList(tip, titleText, rows, emptyText) {
    var modelList = document.createElement('div');
    modelList.className = 'ab-tip-list';
    appendHistoryTooltipListTitle(modelList, titleText);
    if (rows && rows.length) {
      rows.forEach(function(row) {
        var item = document.createElement('div');
        item.className = 'ab-tip-model-row';
        var labelWrap = document.createElement('span');
        labelWrap.className = 'ab-tip-model-label';
        var swatch = document.createElement('span');
        swatch.className = 'ab-tip-swatch';
        swatch.style.background = row.color || 'transparent';
        var lbl = document.createElement('span');
        lbl.textContent = row.label || 'Model';
        labelWrap.appendChild(swatch);
        labelWrap.appendChild(lbl);
        var value = document.createElement('span');
        value.textContent = row.valueText || (formatMetricNumber(row.tokens) + ' - ' + (row.percentLabel || '0%'));
        item.appendChild(labelWrap);
        item.appendChild(value);
        modelList.appendChild(item);
      });
    } else if (emptyText) {
      var empty = document.createElement('div');
      empty.className = 'ab-tip-empty';
      empty.textContent = emptyText;
      modelList.appendChild(empty);
    }
    tip.appendChild(modelList);
  }

  function appendHistoryTooltipStat(parent, labelText, valueText) {
    var row = document.createElement('div');
    row.className = 'ab-tip-stat';
    var label = document.createElement('span');
    label.textContent = labelText;
    var value = document.createElement('strong');
    value.textContent = valueText;
    row.appendChild(label);
    row.appendChild(value);
    parent.appendChild(row);
  }

  function appendHistoryTooltipListTitle(parent, text) {
    var title = document.createElement('div');
    title.className = 'ab-tip-list-title';
    title.textContent = text;
    parent.appendChild(title);
  }

  function positionHistoryTooltip() {
    if (!historyTooltipEl || !historyTooltipAnchor || historyTooltipEl.className.indexOf('hidden') >= 0) { return; }
    var anchorRect = historyTooltipAnchor.getBoundingClientRect();
    var tipRect = historyTooltipEl.getBoundingClientRect();
    var margin = 8;
    var gap = 8;
    var viewportWidth = document.documentElement && document.documentElement.clientWidth ? document.documentElement.clientWidth : window.innerWidth;
    var viewportHeight = document.documentElement && document.documentElement.clientHeight ? document.documentElement.clientHeight : window.innerHeight;
    var left = anchorRect.left + (anchorRect.width - tipRect.width) / 2;
    var top = anchorRect.top - tipRect.height - gap;
    var placement = 'top';

    if (top < margin) { top = anchorRect.bottom + gap; placement = 'bottom'; }
    if (top + tipRect.height > viewportHeight - margin) { top = Math.max(margin, viewportHeight - tipRect.height - margin); }
    if (left < margin) { left = margin; }
    if (left + tipRect.width > viewportWidth - margin) { left = Math.max(margin, viewportWidth - tipRect.width - margin); }

    historyTooltipEl.style.left = Math.round(left) + 'px';
    historyTooltipEl.style.top = Math.round(top) + 'px';
    historyTooltipEl.setAttribute('data-placement', placement);
  }

  function bindHistoryRangeControls(details, providers) {
    var buttons = document.querySelectorAll('[data-usage-history-range]');
    Array.prototype.forEach.call(buttons, function(button) {
      button.addEventListener('click', function() {
        if (button.className.indexOf('unavailable') >= 0) { return; }
        var range = button.getAttribute('data-usage-history-range');
        var provider = button.getAttribute('data-history-provider') || 'claude';
        if (!range) { return; }
        if (provider === 'combined') {
          if (range === currentCombinedHistoryRange) { return; }
          currentCombinedHistoryRange = range;
        } else if (provider === 'claude') {
          if (range === currentClaudeHistoryRange) { return; }
          currentClaudeHistoryRange = range;
        } else {
          if (range === currentCodexHistoryRange) { return; }
          currentCodexHistoryRange = range;
        }
        renderUsageDetails(details || lastUsageDetails, providers);
      });
    });
  }

  function selectClaudeHistoryChartRange(chart, rangeKey) {
    return selectHistoryChartRange(chart, rangeKey, 'Claude');
  }

  function selectCodexHistoryChartRange(chart, rangeKey) {
    return selectHistoryChartRange(chart, rangeKey, 'Codex');
  }

  function selectCombinedHistoryChartRange(chart, rangeKey) {
    return selectHistoryChartRange(chart, rangeKey, 'combined Claude and Codex');
  }

  function selectHistoryChartRange(chart, rangeKey, providerLabel) {
    if (!chart) { return chart; }

    var selectedRange = normalizeAvailableHistoryRange(chart, rangeKey);
    var view = chart.rangeViews && chart.rangeViews[selectedRange];
    var points = view && view.points ? view.points : filterHistoryPointsByRange(chart.points || [], selectedRange);
    var maxTotalTokens = points.reduce(function(max, point) {
      return Math.max(max, Number(point.totalTokens || 0));
    }, view ? Number(view.maxTotalTokens || 0) : 0);

    var ranges = (chart.ranges || []).map(function(range) {
      if (!range) { return range; }
      var available = Boolean(range.available);
      if (range.key === '1D' || range.key === '1W' || range.key === '1M' || range.key === '1Y' || range.key === 'ALL') {
        available = Boolean(range.available && chart.available && chart.points && chart.points.length);
      }
      return {
        key: range.key,
        label: range.label,
        available: available,
        active: range.key === selectedRange
      };
    });

    var hasSourceData = historyPointsHaveSourceData(points);
    var unavailableReason = view && view.unavailableReason && !hasSourceData
      ? view.unavailableReason
      : points.length
        ? undefined
        : 'No ' + providerLabel + ' usage records for this calendar range.';
    var limitation = view && view.limitation ? view.limitation : undefined;

    return {
      available: Boolean(chart.available && points.length),
      key: selectedRange,
      title: chart.title || 'Token trend',
      rangeLabel: view && view.rangeLabel ? view.rangeLabel : claudeHistoryRangeLabel(selectedRange),
      providerLabel: chart.providerLabel,
      unavailableReason: unavailableReason,
      ranges: ranges,
      points: points,
      maxTotalTokens: maxTotalTokens,
      granularity: view && view.granularity,
      granularityLabel: view && view.granularityLabel,
      axisLabel: view && view.axisLabel,
      ariaLabel: view && view.ariaLabel,
      activeBinCount: view && view.activeBinCount,
      activeUnitLabel: view && view.activeUnitLabel,
      limitation: limitation,
      source: chart.source,
      weekdayBreakdown: view && view.weekdayBreakdown,
      apiEquivalentCard: view && view.apiEquivalentCard
    };
  }

  function historyPointsHaveSourceData(points) {
    return (points || []).some(function(point) {
      return !point.isEmpty || Number(point.sourcePointCount || 0) > 0;
    });
  }

  function selectClaudeModelDistributionRange(distribution, chart, rangeKey) {
    return selectModelDistributionRange(distribution, chart, rangeKey, (chart && chart.providerLabel) || (distribution && distribution.providerLabel) || 'Claude');
  }

  function selectCodexModelDistributionRange(distribution, chart, rangeKey) {
    return selectModelDistributionRange(distribution, chart, rangeKey, (chart && chart.providerLabel) || (distribution && distribution.providerLabel) || 'Codex');
  }

  function buildUnavailableModelDistribution(distribution, selectedChart, selectedRange, label) {
    return {
      available: false,
      title: distribution && distribution.title || 'Model distribution',
      rangeLabel: selectedChart && selectedChart.rangeLabel ? selectedChart.rangeLabel : claudeHistoryRangeLabel(selectedRange),
      totalTokens: 0,
      segments: [],
      unavailableReason: 'No ' + label + ' model distribution is available for this range.',
      source: distribution && distribution.source
    };
  }

  function selectModelDistributionRange(distribution, chart, rangeKey, label) {
    if (!distribution || !chart || !chart.available || !chart.points || !chart.points.length) {
      return distribution;
    }

    var selectedRange = normalizeClaudeHistoryRange(rangeKey);
    var selectedChart = selectHistoryChartRange(chart, selectedRange, label);
    var points = selectedChart && selectedChart.points ? selectedChart.points : [];

    if (!points.length) {
      return buildUnavailableModelDistribution(distribution, selectedChart, selectedRange, label);
    }

    var aggregate = aggregateModelDistribution(points);
    var totalTokens = aggregate.reduce(function(sum, entry) { return sum + entry.totalTokens; }, 0);

    if (totalTokens <= 0) {
      return buildUnavailableModelDistribution(distribution, selectedChart, selectedRange, label);
    }

    return {
      available: true,
      title: distribution.title || label + ' model distribution',
      providerLabel: distribution.providerLabel || label,
      rangeLabel: selectedChart && selectedChart.rangeLabel ? selectedChart.rangeLabel : claudeHistoryRangeLabel(selectedRange),
      totalTokens: totalTokens,
      segments: aggregate.map(function(entry) {
        var percent = entry.totalTokens / totalTokens;
        return {
          label: entry.label,
          model: entry.model,
          pricingModel: entry.pricingModel,
          provider: entry.provider,
          providerLabel: entry.providerLabel || distribution.providerLabel || label,
          totalTokens: entry.totalTokens,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheCreationInputTokens: entry.cacheCreationInputTokens,
          cacheReadInputTokens: entry.cacheReadInputTokens,
          apiEquivalentCostUsd: entry.apiEquivalentCostUsd,
          apiEquivalentCostUnavailableReason: entry.apiEquivalentCostUnavailableReason,
          pricingMatchedModel: entry.pricingMatchedModel,
          pricingCurrency: entry.pricingCurrency,
          inputRatePerMillionUsd: entry.inputRatePerMillionUsd,
          outputRatePerMillionUsd: entry.outputRatePerMillionUsd,
          cacheReadRatePerMillionUsd: entry.cacheReadRatePerMillionUsd,
          cacheWriteRatePerMillionUsd: entry.cacheWriteRatePerMillionUsd,
          assistantMessages: entry.assistantMessages,
          percent: percent,
          percentLabel: formatPercentLabel(percent)
        };
      }),
      source: distribution.source
    };
  }

  function modelDistributionAggregationKey(model) {
    var provider = model && model.provider ? model.provider : '';
    var name = model && (model.model || model.pricingModel || model.label) || 'unknown';
    return provider + '\0' + name;
  }

  function copyModelPricingMetadata(target, source) {
    if (!target || !source) { return; }
    target.pricingMatchedModel = target.pricingMatchedModel || source.pricingMatchedModel;
    target.pricingCurrency = target.pricingCurrency || source.pricingCurrency;
    target.inputRatePerMillionUsd = target.inputRatePerMillionUsd !== undefined ? target.inputRatePerMillionUsd : source.inputRatePerMillionUsd;
    target.outputRatePerMillionUsd = target.outputRatePerMillionUsd !== undefined ? target.outputRatePerMillionUsd : source.outputRatePerMillionUsd;
    target.cacheReadRatePerMillionUsd = target.cacheReadRatePerMillionUsd !== undefined ? target.cacheReadRatePerMillionUsd : source.cacheReadRatePerMillionUsd;
    target.cacheWriteRatePerMillionUsd = target.cacheWriteRatePerMillionUsd !== undefined ? target.cacheWriteRatePerMillionUsd : source.cacheWriteRatePerMillionUsd;
  }

  function mergeModelDistributionCost(target, source) {
    copyModelPricingMetadata(target, source);
    var cost = Number(source && source.apiEquivalentCostUsd);
    if (isFinite(cost) && cost >= 0 && !target.apiEquivalentCostUnavailableReason) {
      target.apiEquivalentCostUsd = Number(target.apiEquivalentCostUsd || 0) + cost;
    } else {
      target.apiEquivalentCostUsd = undefined;
      target.apiEquivalentCostUnavailableReason = source && source.apiEquivalentCostUnavailableReason || 'Pricing unavailable';
    }
  }

  function aggregateModelDistribution(points) {
    return aggregateCombinedModelDistribution(points);
  }

  function filterHistoryPointsByRange(points, rangeKey) {
    var existing = (points || []).filter(function(p) { return p && p.dateKey; });
    if (!existing.length) { return []; }
    existing.sort(function(a, b) { return a.dateKey.localeCompare(b.dateKey); });
    var limit = claudeHistoryRangePointLimit(rangeKey);
    return existing.slice(-limit);
  }

  function normalizeAvailableHistoryRange(chart, rangeKey) {
    var normalized = normalizeClaudeHistoryRange(rangeKey);
    var ranges = chart && chart.ranges ? chart.ranges : [];
    var available = ranges.filter(function(range) { return range && range.available; });
    var requested = available.find(function(range) { return range.key === normalized; });
    if (requested) { return normalized; }
    var fallback = available.find(function(range) { return range.key === '1M'; }) || available[0];
    return fallback && fallback.key ? fallback.key : normalized;
  }

  function countActiveHistoryDays(points) {
    return (points || []).filter(function(point) {
      return Number(point.totalTokens || 0) > 0 || Number(point.assistantMessages || 0) > 0;
    }).length;
  }

  function claudeHistoryRangePointLimit(rangeKey) {
    switch (normalizeClaudeHistoryRange(rangeKey)) {
      case '1D': return 1;
      case '1W': return 7;
      case '1M': return 30;
      case '1Y': return 365;
      case 'ALL': return 365;
      default: return 30;
    }
  }

  function claudeHistoryRangeLabel(rangeKey) {
    switch (normalizeClaudeHistoryRange(rangeKey)) {
      case '1D': return '1D / today (day-level)';
      case '1W': return '1W / daily bins';
      case '1M': return '1M / daily bins';
      case '1Y': return '1Y / weekly bins';
      case 'ALL': return 'ALL / monthly bins (12M loaded)';
      default: return '1M / 30d';
    }
  }

  function normalizeClaudeHistoryRange(rangeKey) {
    if (rangeKey === '1D' || rangeKey === '1W' || rangeKey === '1M' || rangeKey === '1Y' || rangeKey === 'ALL') {
      return rangeKey;
    }
    return '1M';
  }

  function formatPercentLabel(value) {
    var numeric = Number(value || 0);
    if (!Number.isFinite(numeric) || numeric <= 0) { return '0%'; }
    if (numeric < 0.01) { return '<1%'; }
    return Math.round(numeric * 100) + '%';
  }

  function selectCombinedHistoryMetricCardsRange(chart, rangeKey) {
    var selectedRange = normalizeClaudeHistoryRange(rangeKey);
    var source = chart && chart.source;
    var points = chart && chart.points ? chart.points : [];
    var apiCard = preparedHistoryApiEquivalentCard(chart);

    if (!chart || !chart.available || !points.length) {
      var unavailableCards = [
        buildRangeHistoryMetricCard('combinedHistoryActivity', rangeCardLabel(selectedRange, 'activity'), 'Unavailable', 'Provider activity unavailable', false, source),
        buildRangeHistoryMetricCard('combinedHistoryTokens', rangeCardLabel(selectedRange, 'tokens'), 'Unavailable', 'Provider totals unavailable', false, source),
        buildRangeHistoryMetricCard('combinedHistoryInputOutput', rangeCardLabel(selectedRange, 'inputOutput'), 'Unavailable', 'Provider input/output unavailable', false, source),
        buildRangeHistoryMetricCard('combinedHistoryCache', rangeCardLabel(selectedRange, 'cache'), 'Unavailable', 'Provider cache unavailable', false, source)
      ];
      if (apiCard) { unavailableCards.push(apiCard); }
      return unavailableCards;
    }

    var totals = summarizeHistoryPoints(points);
    var providerTotals = summarizeCombinedProviderSegments(points);
    var metricCards = [
      buildRangeHistoryMetricCard('combinedHistoryActivity', rangeCardLabel(selectedRange, 'activity'),
        formatMetricNumber(totals.assistantMessages),
        formatProviderTotalDetail(providerTotals, 'assistantMessages'),
        true, source,
        formatProviderTotalDetailLines(providerTotals, 'assistantMessages')),
      buildRangeHistoryMetricCard('combinedHistoryTokens', rangeCardLabel(selectedRange, 'tokens'),
        formatMetricNumber(totals.totalTokens),
        formatProviderTotalDetail(providerTotals, 'totalTokens'),
        true, source,
        formatProviderTotalDetailLines(providerTotals, 'totalTokens')),
      buildRangeHistoryMetricCard('combinedHistoryInputOutput', rangeCardLabel(selectedRange, 'inputOutput'),
        formatMetricNumber(totals.inputTokens) + ' / ' + formatMetricNumber(totals.outputTokens),
        formatProviderInputOutputDetail(providerTotals),
        true, source,
        formatProviderInputOutputDetailLines(providerTotals)),
      buildRangeHistoryMetricCard('combinedHistoryCache', rangeCardLabel(selectedRange, 'cache'),
        formatMetricNumber(totals.cacheTokens),
        formatProviderTotalDetail(providerTotals, 'cacheTokens'),
        true, source,
        formatProviderTotalDetailLines(providerTotals, 'cacheTokens'))
    ];
    if (apiCard) { metricCards.push(apiCard); }
    return metricCards;
  }

  function preparedHistoryApiEquivalentCard(chart) {
    return chart && chart.apiEquivalentCard;
  }

  function summarizeCombinedProviderSegments(points) {
    var totals = { claude: emptyProviderTotals(), codex: emptyProviderTotals() };
    (points || []).forEach(function(point) {
      (point.providerSegments || []).forEach(function(segment) {
        if (!segment || (segment.provider !== 'claude' && segment.provider !== 'codex')) { return; }
        var target = totals[segment.provider];
        target.totalTokens += Number(segment.totalTokens || 0);
        target.inputTokens += Number(segment.inputTokens || 0);
        target.outputTokens += Number(segment.outputTokens || 0);
        target.cacheTokens += Number(segment.cacheTokens || 0);
        target.cacheCreationTokens += Number(segment.cacheCreationTokens || 0);
        target.cacheReadTokens += Number(segment.cacheReadTokens || 0);
        target.assistantMessages += Number(segment.assistantMessages || 0);
      });
    });
    return totals;
  }

  function emptyProviderTotals() {
    return { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, assistantMessages: 0 };
  }

  function formatProviderTotalDetail(providerTotals, field) {
    return 'Claude ' + formatMetricNumber(providerTotals.claude[field]) + ' · Codex ' + formatMetricNumber(providerTotals.codex[field]);
  }

  function formatProviderInputOutputDetail(providerTotals) {
    return 'Claude ' + formatMetricNumber(providerTotals.claude.inputTokens) + ' / ' + formatMetricNumber(providerTotals.claude.outputTokens) +
      ' · Codex ' + formatMetricNumber(providerTotals.codex.inputTokens) + ' / ' + formatMetricNumber(providerTotals.codex.outputTokens);
  }

  function formatProviderTotalDetailLines(providerTotals, field) {
    return providerBreakdownLines(
      Number(providerTotals.claude[field] || 0),
      Number(providerTotals.codex[field] || 0),
      function(total) { return formatMetricNumber(total); }
    );
  }

  function formatProviderInputOutputDetailLines(providerTotals) {
    var claudeTotal = Number(providerTotals.claude.inputTokens || 0) + Number(providerTotals.claude.outputTokens || 0);
    var codexTotal = Number(providerTotals.codex.inputTokens || 0) + Number(providerTotals.codex.outputTokens || 0);
    return providerBreakdownLines(claudeTotal, codexTotal, function(_total, provider) {
      var totals = providerTotals[provider];
      return formatMetricNumber(totals.inputTokens) + ' / ' + formatMetricNumber(totals.outputTokens);
    });
  }

  function providerBreakdownLines(claudeTotal, codexTotal, formatValue) {
    var lines = [];
    if (claudeTotal > 0) { lines.push('Claude: ' + formatValue(claudeTotal, 'claude')); }
    if (codexTotal > 0) { lines.push('Codex: ' + formatValue(codexTotal, 'codex')); }
    return lines.length >= 2 ? lines : undefined;
  }

  function selectedPointDateBounds(selectedPoints) {
    var minDate = null, maxDate = null;
    (selectedPoints || []).forEach(function(p) {
      if (!p || !p.dateKey) { return; }
      var start = p.binStartDateKey || p.dateKey;
      var end = p.binEndDateKey || p.dateKey;
      if (minDate === null || start < minDate) { minDate = start; }
      if (maxDate === null || end > maxDate) { maxDate = end; }
    });
    return minDate && maxDate ? { minDate: minDate, maxDate: maxDate } : undefined;
  }

  function sourceDisplayLabel(point) {
    return point && point.sourceLabel ? point.sourceLabel : (point && point.source === 'local' ? 'Local' : 'Snapshot');
  }

  function computeSourceBreakdown(chart, selectedPoints) {
    if (!chart || !chart.points || !chart.points.length) { return undefined; }
    var hasSourceMarkers = chart.points.some(function(p) { return p && p.source; });
    if (!hasSourceMarkers) { return undefined; }
    var bounds = selectedPointDateBounds(selectedPoints);
    if (!bounds) { return undefined; }
    var bySource = {};
    chart.points.forEach(function(p) {
      if (!p || !p.source || !p.dateKey) { return; }
      if (p.dateKey < bounds.minDate || p.dateKey > bounds.maxDate) { return; }
      var key = sourceDisplayLabel(p);
      if (!bySource[key]) {
        bySource[key] = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, assistantMessages: 0 };
      }
      bySource[key].totalTokens += Number(p.totalTokens || 0);
      bySource[key].inputTokens += Number(p.inputTokens || 0);
      bySource[key].outputTokens += Number(p.outputTokens || 0);
      bySource[key].cacheTokens += Number(p.cacheTokens || 0);
      bySource[key].cacheCreationTokens += Number(p.cacheCreationTokens || 0);
      bySource[key].cacheReadTokens += Number(p.cacheReadTokens || 0);
      bySource[key].assistantMessages += Number(p.assistantMessages || 0);
    });
    var keys = Object.keys(bySource).filter(function(k) { return bySource[k].totalTokens > 0 || bySource[k].assistantMessages > 0; });
    if (!keys.length) { return undefined; }
    return keys.map(function(k) { return { label: k, totals: bySource[k] }; });
  }

  function formatSourceBreakdownLines(breakdown, formatFn) {
    if (!breakdown || !breakdown.length) { return undefined; }
    return breakdown.map(function(entry) {
      return entry.label + ': ' + formatFn(entry.totals);
    });
  }

  function selectCombinedModelDistributionRange(details, chart, rangeKey) {
    var selectedRange = normalizeClaudeHistoryRange(rangeKey);
    var source = (chart && chart.source) || (details && details.combinedHistoryChart && details.combinedHistoryChart.source);
    var points = chart && chart.points ? chart.points : [];

    if (!chart || !chart.available || !points.length) {
      return { available: false, title: 'Model distribution',
        rangeLabel: chart && chart.rangeLabel ? chart.rangeLabel : claudeHistoryRangeLabel(selectedRange),
        totalTokens: 0, segments: [],
        unavailableReason: 'No combined model distribution is available for this range.', source: source };
    }

    var aggregate = aggregateCombinedModelDistribution(points);
    var totalTokens = aggregate.reduce(function(sum, entry) { return sum + entry.totalTokens; }, 0);

    if (totalTokens <= 0) {
      return { available: false, title: 'Model distribution',
        rangeLabel: chart.rangeLabel || claudeHistoryRangeLabel(selectedRange),
        totalTokens: 0, segments: [],
        unavailableReason: 'No combined model distribution is available for this range.', source: source };
    }

    return {
      available: true, title: 'Model distribution',
      rangeLabel: chart.rangeLabel || claudeHistoryRangeLabel(selectedRange),
      totalTokens: totalTokens,
      segments: aggregate.map(function(entry) {
        var percent = entry.totalTokens / totalTokens;
        return {
          label: entry.label,
          model: entry.model,
          pricingModel: entry.pricingModel,
          provider: entry.provider,
          providerLabel: entry.providerLabel,
          totalTokens: entry.totalTokens,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheCreationInputTokens: entry.cacheCreationInputTokens,
          cacheReadInputTokens: entry.cacheReadInputTokens,
          apiEquivalentCostUsd: entry.apiEquivalentCostUsd,
          apiEquivalentCostUnavailableReason: entry.apiEquivalentCostUnavailableReason,
          pricingMatchedModel: entry.pricingMatchedModel,
          pricingCurrency: entry.pricingCurrency,
          inputRatePerMillionUsd: entry.inputRatePerMillionUsd,
          outputRatePerMillionUsd: entry.outputRatePerMillionUsd,
          cacheReadRatePerMillionUsd: entry.cacheReadRatePerMillionUsd,
          cacheWriteRatePerMillionUsd: entry.cacheWriteRatePerMillionUsd,
          assistantMessages: entry.assistantMessages,
          percent: percent,
          percentLabel: formatPercentLabel(percent)
        };
      }),
      source: source
    };
  }

  function aggregateCombinedModelDistribution(points) {
    var byModel = {};
    (points || []).forEach(function(point) {
      (point.models || []).forEach(function(model) {
        var key = modelDistributionAggregationKey(model);
        var modelName = model.model || model.label || 'unknown';
        if (!byModel[key]) {
          byModel[key] = {
            label: model.label || modelName,
            model: modelName,
            pricingModel: model.pricingModel || model.model || model.label || modelName,
            provider: model.provider,
            providerLabel: model.providerLabel,
            totalTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
            assistantMessages: 0,
            apiEquivalentCostUsd: 0
          };
        }
        byModel[key].totalTokens += Number(model.totalTokens || 0);
        byModel[key].inputTokens += Number(model.inputTokens || 0);
        byModel[key].outputTokens += Number(model.outputTokens || 0);
        byModel[key].cacheCreationInputTokens += Number(model.cacheCreationInputTokens || 0);
        byModel[key].cacheReadInputTokens += Number(model.cacheReadInputTokens || 0);
        byModel[key].assistantMessages += Number(model.assistantMessages || 0);
        mergeModelDistributionCost(byModel[key], model);
      });
    });
    return Object.keys(byModel)
      .map(function(key) { return byModel[key]; })
      .filter(function(entry) { return entry.totalTokens > 0; })
      .sort(function(a, b) { return b.totalTokens - a.totalTokens; });
  }

  function selectClaudeHistoryMetricCardsRange(chart, rangeKey) {
    if (!chart || !chart.available || !chart.points || !chart.points.length) { return []; }

    var selectedRange = normalizeClaudeHistoryRange(rangeKey);
    var selectedChart = selectHistoryChartRange(chart, selectedRange, 'Claude');
    selectedRange = selectedChart && selectedChart.key ? selectedChart.key : selectedRange;
    var points = selectedChart && selectedChart.points ? selectedChart.points : [];
    if (!points.length) { return []; }

    var totals = summarizeHistoryPoints(points);
    var sourceBreakdown = computeSourceBreakdown(chart, points);
    var metricCards = [
      buildRangeHistoryMetricCard('historyActivity', rangeCardLabel(selectedRange, 'activity'), formatMetricNumber(totals.assistantMessages), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.assistantMessages); })),
      buildRangeHistoryMetricCard('historyTokens', rangeCardLabel(selectedRange, 'tokens'), formatMetricNumber(totals.totalTokens), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.totalTokens); })),
      buildRangeHistoryMetricCard('historyInputOutput', rangeCardLabel(selectedRange, 'inputOutput'),
        formatMetricNumber(totals.inputTokens) + ' / ' + formatMetricNumber(totals.outputTokens),
        '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.inputTokens) + ' / ' + formatMetricNumber(t.outputTokens); })),
      buildRangeHistoryMetricCard('historyCache', rangeCardLabel(selectedRange, 'cache'), formatMetricNumber(totals.cacheTokens), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.cacheTokens); }))
    ];
    var apiCard = preparedHistoryApiEquivalentCard(selectedChart);
    if (apiCard) { metricCards.push(apiCard); }
    return metricCards;
  }

  function selectCodexHistoryMetricCardsRange(chart, rangeKey) {
    if (!chart || !chart.available || !chart.points || !chart.points.length) { return []; }

    var selectedRange = normalizeClaudeHistoryRange(rangeKey);
    var selectedChart = selectHistoryChartRange(chart, selectedRange, 'Codex');
    selectedRange = selectedChart && selectedChart.key ? selectedChart.key : selectedRange;
    var points = selectedChart && selectedChart.points ? selectedChart.points : [];
    if (!points.length) { return []; }

    var totals = summarizeHistoryPoints(points);
    var sourceBreakdown = computeSourceBreakdown(chart, points);
    var metricCards = [
      buildRangeHistoryMetricCard('codexHistoryActivity', codexRangeCardLabel(selectedRange, 'activity'), formatMetricNumber(totals.assistantMessages), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.assistantMessages); })),
      buildRangeHistoryMetricCard('codexHistoryTokens', codexRangeCardLabel(selectedRange, 'tokens'), formatMetricNumber(totals.totalTokens), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.totalTokens); })),
      buildRangeHistoryMetricCard('codexHistoryInputOutput', codexRangeCardLabel(selectedRange, 'inputOutput'),
        formatMetricNumber(totals.inputTokens) + ' / ' + formatMetricNumber(totals.outputTokens),
        '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.inputTokens) + ' / ' + formatMetricNumber(t.outputTokens); })),
      buildRangeHistoryMetricCard('codexHistoryCache', codexRangeCardLabel(selectedRange, 'cache'), formatMetricNumber(totals.cacheTokens), '', true, chart.source,
        formatSourceBreakdownLines(sourceBreakdown, function(t) { return formatMetricNumber(t.cacheTokens); }))
    ];
    var apiCard = preparedHistoryApiEquivalentCard(selectedChart);
    if (apiCard) { metricCards.push(apiCard); }
    return metricCards;
  }

  function codexRangeCardLabel(rangeKey, kind) {
    var prefix = normalizeClaudeHistoryRange(rangeKey);
    switch (kind) {
      case 'history': return prefix + ' history';
      case 'tokens': return prefix + ' tokens';
      case 'inputOutput': return prefix + ' Input / Output';
      case 'activity': return prefix + ' Messages/Turns';
      case 'cache': return prefix + ' cache';
      case 'apiEquivalent': return prefix + ' API-equivalent';
      default: return prefix;
    }
  }

  function summarizeHistoryPoints(points) {
    return points.reduce(function(totals, point) {
      totals.totalTokens += Number(point.totalTokens || 0);
      totals.inputTokens += Number(point.inputTokens || 0);
      totals.outputTokens += Number(point.outputTokens || 0);
      totals.cacheTokens += Number(point.cacheTokens || 0);
      totals.cacheCreationTokens += Number(point.cacheCreationTokens || 0);
      totals.cacheReadTokens += Number(point.cacheReadTokens || 0);
      totals.assistantMessages += Number(point.assistantMessages || 0);
      return totals;
    }, { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, assistantMessages: 0 });
  }

  function buildRangeHistoryMetricCard(key, label, value, detail, available, source, detailLines, detailTooltip) {
    var card = { key: key, label: label, value: value, detail: detail, available: available, source: source };
    if (detailLines && detailLines.length) { card.detailLines = detailLines; }
    if (detailTooltip) { card.detailTooltip = detailTooltip; }
    return card;
  }

  function rangeCardLabel(rangeKey, kind) {
    var prefix = normalizeClaudeHistoryRange(rangeKey);
    switch (kind) {
      case 'history': return prefix + ' history';
      case 'tokens': return prefix + ' tokens';
      case 'inputOutput': return prefix + ' Input / Output';
      case 'activity': return prefix + ' Messages/Turns';
      case 'cache': return prefix + ' cache';
      case 'apiEquivalent': return prefix + ' API-equivalent';
      default: return prefix;
    }
  }

  function renderUsageMetricCard(card) {
    var unavailableClass = card && card.available ? '' : ' unavailable';
    var detailTooltipAttrs = card && card.detailTooltip ? renderUsageNoteTooltipAttributes(card.label || 'Metric detail', card.detailTooltip) : '';
    return '<section class="usage-metric-card' + unavailableClass + '">' +
      '<div class="usage-metric-label"><span class="usage-metric-label-text">' + esc(card.label || 'Metric') + '</span></div>' +
      '<div class="usage-metric-value">' + esc(card.value || 'Unavailable') + '</div>' +
      '<div class="usage-metric-detail"' + detailTooltipAttrs + '>' + renderMetricDetail(card) + '</div>' +
    '</section>';
  }

  function renderMetricDetail(card) {
    var detailLines = renderMetricDetailLines(card);
    return detailLines || esc(card && card.detail || '');
  }

  function renderMetricDetailLines(card) {
    if (!card || !Array.isArray(card.detailLines) || !card.detailLines.length) { return ''; }
    return card.detailLines.map(function(line) { return esc(line); }).join('<br>');
  }

  function renderUsageDetailsProvider(provider) {
    var unavailableClass = provider && provider.available ? '' : ' unavailable';
    var subtitle = provider.model || provider.workspace || 'model/workspace unknown';
    return '<section class="usage-details-provider' + unavailableClass + '">' +
      '<div class="usage-details-provider-head">' +
        '<div>' +
          '<div class="usage-details-provider-title">' + esc(provider.label || provider.provider || 'Provider') + '</div>' +
          '<div class="usage-details-provider-sub">' + esc(subtitle) + '</div>' +
        '</div>' +
      '</div>' +
      renderUsageDetailsRow('Current tokens', formatMetricNumber(provider.currentTokens)) +
      renderUsageDetailsRow('Total tokens', formatMetricNumber(provider.totalTokens)) +
      renderUsageDetailsRow('Input', formatMetricNumber(provider.inputTokens)) +
      renderUsageDetailsRow('Output', formatMetricNumber(provider.outputTokens)) +
      renderUsageDetailsRow('Cache read', formatMetricNumber(provider.cacheReadTokens)) +
      renderUsageDetailsRow('Cache write', formatMetricNumber(provider.cacheWriteTokens)) +
      renderUsageDetailsRow('Reasoning', formatMetricNumber(provider.reasoningTokens)) +
      renderUsageDetailsRow('API equiv.', formatMetricUsd(provider.apiEquivalentCostUsd)) +
    '</section>';
  }

  function renderUsageDetailsRow(label, value) {
    return '<div class="usage-details-row"><span>' + esc(label) + '</span><span>' + esc(value) + '</span></div>';
  }

  function addThousandsSeparators(numStr) {
    var parts = numStr.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
  }

  function formatMetricNumber(value) {
    var n = Number(value);
    if (!isFinite(n)) { return '—'; }
    if (n >= 1000000000) { return addThousandsSeparators((n / 1000000000).toFixed(1)) + 'B'; }
    if (n >= 1000000) { return addThousandsSeparators((n / 1000000).toFixed(1)) + 'M'; }
    if (n >= 1000) { return addThousandsSeparators((n / 1000).toFixed(1)) + 'K'; }
    return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatMetricUsd(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) { return '—'; }
    return '$' + addThousandsSeparators(n >= 100 ? n.toFixed(0) : n.toFixed(2));
  }

  function scopeProvidersByTab(providers, tab) {
    // At-a-glance always shows every source row as-is; split/combined never affects it.
    if (tab === 'overview') { return providers || []; }
    if (tab === 'antigravity') {
      return (providers || []).filter(function(p) {
        return p && (p.provider === 'antigravity-gemini' || p.provider === 'antigravity-claude-gpt');
      });
    }
    return (providers || []).filter(function(p) { return p && p.provider === tab; });
  }

  function dashboardAggregateProviders(providers) {
    var seen = {};
    var result = [];
    (providers || []).forEach(function(provider) {
      var key = provider && provider.provider;
      if ((key === 'claude' || key === 'codex') && !seen[key]) {
        seen[key] = true;
        result.push(key);
      }
    });
    return result;
  }

  function isProviderSourceSplitAvailable(providers) {
    return Boolean(providers && providers.filter(Boolean).length > 1);
  }

  function combineProviderSourceRows(providers) {
    var byProvider = {};
    (providers || []).forEach(function(provider) {
      if (!provider) { return; }
      var key = provider.provider || provider.label || 'provider';
      if (!byProvider[key]) {
        byProvider[key] = Object.assign({}, provider, {
          label: provider.provider === 'codex' ? 'Codex' : provider.provider === 'claude' ? 'Claude' : provider.label,
          machineLabel: undefined,
          windows: provider.windows || [],
          mergedSourceCount: 1
        });
        return;
      }
      var existing = byProvider[key];
      existing.stale = Boolean(existing.stale || provider.stale);
      existing.mergedSourceCount += 1;
      existing.windows = mergeProviderWindows(existing.windows || [], provider.windows || []);
    });
    return Object.keys(byProvider).map(function(key) { return byProvider[key]; });
  }

  function mergeProviderWindows(left, right) {
    var byKey = {};
    (left || []).concat(right || []).forEach(function(window) {
      if (!window || !window.key) { return; }
      var existing = byKey[window.key];
      if (!existing || Number(window.usedPercent || -1) > Number(existing.usedPercent || -1)) {
        byKey[window.key] = window;
      }
    });
    return ['sevenDay', 'fiveHour', 'sevenDayOpus']
      .map(function(key) { return byKey[key]; })
      .filter(Boolean);
  }

  function scopeDetailsByTab(details, tab) {
    if (!details) { return details; }
    if (tab === 'overview') {
      // Overview split is provider-level only; source panels belong to provider tabs.
      return Object.assign({}, details, {
        claudeSourceHistoryPanels: undefined,
        codexSourceHistoryPanels: undefined,
        claudeSourceModelDistributionPanels: undefined,
        codexSourceModelDistributionPanels: undefined
      });
    }
    if (tab === 'claude') {
      return Object.assign({}, details, {
        codexHistoryChart: undefined,
        codexModelDistribution: undefined,
        combinedHistoryChart: undefined,
        codexHistorySectionLabel: undefined,
        codexModelDistributionSectionLabel: undefined,
        combinedHistorySectionLabel: undefined,
        combinedModelDistributionSectionLabel: undefined,
        codexSourceHistoryPanels: undefined,
        codexSourceModelDistributionPanels: undefined,
        providers: (details.providers || []).filter(function(p) { return p && p.provider === 'claude'; })
      });
    }
    if (tab === 'codex') {
      return Object.assign({}, details, {
        historyChart: undefined,
        modelDistribution: undefined,
        combinedHistoryChart: undefined,
        claudeHistorySectionLabel: undefined,
        claudeModelDistributionSectionLabel: undefined,
        combinedHistorySectionLabel: undefined,
        combinedModelDistributionSectionLabel: undefined,
        claudeSourceHistoryPanels: undefined,
        claudeSourceModelDistributionPanels: undefined,
        providers: (details.providers || []).filter(function(p) { return p && p.provider === 'codex'; })
      });
    }
    if (tab === 'antigravity') {
      return Object.assign({}, details, {
        historyChart: undefined,
        codexHistoryChart: undefined,
        modelDistribution: undefined,
        codexModelDistribution: undefined,
        combinedHistoryChart: undefined,
        claudeHistorySectionLabel: undefined,
        codexHistorySectionLabel: undefined,
        claudeModelDistributionSectionLabel: undefined,
        codexModelDistributionSectionLabel: undefined,
        combinedHistorySectionLabel: undefined,
        combinedModelDistributionSectionLabel: undefined,
        claudeSourceHistoryPanels: undefined,
        codexSourceHistoryPanels: undefined,
        claudeSourceModelDistributionPanels: undefined,
        codexSourceModelDistributionPanels: undefined,
        providers: (details.providers || []).filter(function(p) {
          return p && (p.provider === 'antigravity-gemini' || p.provider === 'antigravity-claude-gpt');
        })
      });
    }
    return details;
  }

  function renderUsageDashboardSections(model) {
    var tabKey = currentUsageProviderTab;
    renderHistoryProgressNote(model);
    syncTabs(model);
    renderRefillRail(model, tabKey);
    if (renderExtraTab(model, tabKey)) {
      return;
    }
    if (tabKey === 'openai') {
      renderOpenAiAnalyticsTab(model);
      return;
    }
    var providers = scopeProvidersByTab(model.providers, tabKey);
    var scopedDetails = scopeDetailsByTab(model.details, tabKey);
    renderDashboardForSources({
      tabKey: tabKey,
      label: dashboardTabLabel(model, tabKey),
      providers: providers,
      remoteGroups: model.remoteProviders,
      details: scopedDetails
    });
  }

  /** Provider tabs follow the enabled sources; the Refills tab needs refill data. */
  function syncTabs(model) {
    var known = (model && model.tabs || []).map(function (t) { return t.key; });
    Array.prototype.slice.call(document.querySelectorAll('.tab')).forEach(function (button) {
      var key = button.getAttribute('data-provider-tab');
      var extra = key === 'refills' ? Boolean(model && model.refills) : key === 'bonusFuel' && Boolean(model && model.bonusFuel);
      button.hidden = !(extra || known.indexOf(key) >= 0 || !model || !model.tabs);
    });
  }

  function formatWhen(iso) {
    var date = new Date(iso);
    // History keeps 90 days, so a weekday alone does not say which week.
    return isNaN(date.getTime()) ? '' : date.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function renderRefillRail(model, tabKey) {
    var rail = byId('usageRefillRail');
    if (!rail) { return; }
    var refills = model && model.refills;
    var next = refills && refills.upcoming.filter(function (item) { return item.resetsAtIso; })[0];
    var latest = refills && refills.latest;
    rail.hidden = tabKey !== 'overview' || !(next || latest);
    if (rail.hidden) { rail.innerHTML = ''; return; }
    rail.innerHTML = (next ? '<span><strong>Next refill:</strong> ' + esc(next.label) + ' ' + esc(next.window) + ', ' + esc(formatWhen(next.resetsAtIso)) + ' \u00b7 ' + esc(next.text) + '</span>' : '')
      + (latest ? '<span><strong>Latest observed:</strong> ' + esc(latest.label) + ' ' + esc(latest.window) + ', ' + esc(formatWhen(latest.atIso)) + '</span>' : '');
  }

  function renderRefillsTab(refills) {
    var upcoming = refills.upcoming.map(function (item) {
      return '<tr><td>' + esc(item.label) + '</td><td>' + esc(item.window) + '</td><td>' + esc(item.resetsAtIso ? formatWhen(item.resetsAtIso) : '\u2014') + '</td><td>' + esc(item.text) + '</td></tr>';
    }).join('');
    var history = refills.history.map(function (item) {
      var when = item.fromIso ? formatWhen(item.fromIso) + ' to ' + formatWhen(item.atIso) : formatWhen(item.atIso);
      return '<tr><td>' + esc(item.label) + '</td><td>' + esc(item.window) + '</td><td>' + esc(when) + '</td><td>' + esc(item.text) + '</td></tr>';
    }).join('');
    var alerts = '5-hour alerts ' + (refills.alertsFiveHour ? 'on' : 'off') + ', weekly alerts ' + (refills.alertsSevenDay ? 'on' : 'off')
      + (refills.mutedInWindow ? ', muted in this window' : '') + '.';
    return '<h3 class="usage-section-title">Upcoming resets</h3>'
      + (upcoming ? '<table class="usage-table">' + upcoming + '</table>' : '<div class="usage-empty">No reset times are reported yet.</div>')
      + '<h3 class="usage-section-title">Observed changes</h3>'
      + (history ? '<table class="usage-table">' + history + '</table>' : '<div class="usage-empty">Nothing observed yet. A refill is recorded only when a live reading confirms it.</div>')
      + '<p class="muted">' + esc(alerts) + '</p><div class="usage-header-actions">'
      + '<button type="button" class="btn-secondary" data-extra-action="toggleRefillMute">' + (refills.mutedInWindow ? 'Unmute this window' : 'Mute this window') + '</button>'
      + '<button type="button" class="btn-secondary" data-extra-action="openSettings">Alert settings</button></div>';
  }

  // OpenCode telemetry tab: recorded harness consumption, separate from provider quota tabs.
  // Independent counters only; the model never carries a combined total or billable value.
  function renderOpenCodeTelemetryTab(telemetry) {
    if (!telemetry) { return ''; }
    var html = '<h3 class="usage-section-title">OpenCode consumption</h3>';
    if (!telemetry.available) {
      return html
        + '<div class="usage-empty">' + esc(telemetry.reasonLabel || 'OpenCode telemetry is unavailable.') + '</div>'
        + '<p class="muted">' + esc(telemetry.observedLabel || 'observation time unknown') + '</p>'
        + '<p class="muted">' + esc(telemetry.basisNote) + '</p>';
    }
    return html
      + '<p class="muted">Read-only from local OpenCode session records; ' + esc(telemetry.observedLabel) + '.</p>'
      + renderMetricGrid(telemetry.cards, 'No OpenCode telemetry is available.')
      + '<p class="muted">' + esc(telemetry.basisNote) + '</p>';
  }

  var bonusFuelOpenSections = { history: false, dismissed: false };

  function actionButton(action, text, value, extraClass) {
    var cls = extraClass || 'btn-secondary';
    return '<button type="button" class="' + escAttr(cls) + '" data-extra-action="' + escAttr(action) + '"' + (value ? ' data-extra-value="' + escAttr(value) + '"' : '') + '>' + esc(text) + '</button>';
  }

  function bonusLink(action, text, value, title) {
    return '<button type="button" class="bf-link" data-extra-action="' + escAttr(action) + '"'
      + (value ? ' data-extra-value="' + escAttr(value) + '"' : '')
      + (title ? ' title="' + escAttr(title) + '"' : '')
      + '>' + esc(text) + '</button>';
  }

  function bonusSlugsAttr(item) {
    if (item && Array.isArray(item.slugs) && item.slugs.length) {
      return item.slugs.join(',');
    }
    return item && item.slug ? item.slug : '';
  }

  function renderBonusCard(item, options) {
    var opts = options || {};
    var tone = item.tone || 'active';
    var slugs = bonusSlugsAttr(item);
    var badges = '';
    if (item.isNew) {
      badges += '<span class="bf-badge bf-badge-new">New</span>';
    } else if (item.isUpdated) {
      badges += '<span class="bf-badge bf-badge-updated">Updated</span>';
    }
    if (item.statusLabel) {
      badges += '<span class="bf-badge bf-badge-' + escAttr(tone) + '">' + esc(item.statusLabel) + '</span>';
    }

    var facts = [];
    if (item.typeLabel) {
      facts.push('<span class="bf-fact">' + esc(item.typeLabel) + '</span>');
    }
    if (item.eligibilityLabel) {
      facts.push('<span class="bf-fact' + (item.eligibilityUnknown ? ' is-uncertain' : '') + '">' + esc(item.eligibilityLabel) + '</span>');
    }
    if (item.dateLabel) {
      facts.push('<span class="bf-fact">' + esc(item.dateLabel) + '</span>');
    }
    if (item.expectedLabel) {
      facts.push('<span class="bf-fact bf-fact-emphasis">Expected ' + esc(item.expectedLabel) + '</span>');
    }
    if (item.expiryLabel) {
      facts.push('<span class="bf-fact' + (item.expiryUrgent ? ' is-urgent' : item.expiryUnknown ? ' is-uncertain' : '') + '">' + esc(item.expiryLabel) + '</span>');
    }

    var primaryAction = item.usageProvider
      ? actionButton('openBonusLink', 'Check account', 'usage:' + item.usageProvider, 'bf-btn-check')
      : '';
    var detailsLink = bonusLink('openBonusLink', 'Details', item.slug, 'View public announcement on QuotaResets');
    var dismissBtn = opts.allowDismiss !== false && slugs
      ? '<button type="button" class="bf-dismiss-btn" data-extra-action="dismissBonusItem" data-extra-value="' + escAttr(slugs) + '" title="Dismiss this announcement" aria-label="Dismiss ' + escAttr(item.title) + '">Dismiss</button>'
      : '';

    return '<article class="bf-card bf-tone-' + escAttr(tone) + '">'
      + '<div class="bf-card-head">'
        + '<span class="bf-provider bf-provider-' + escAttr(item.provider || 'other') + '">' + esc(item.providerLabel || '') + '</span>'
        + '<div class="bf-badges">' + badges + '</div>'
      + '</div>'
      + '<h4 class="bf-card-title">' + esc(item.title) + '</h4>'
      + '<div class="bf-facts">' + facts.join('') + '</div>'
      + (item.uncertaintyNote ? '<div class="bf-uncertainty">' + esc(item.uncertaintyNote) + '</div>' : '')
      + (item.excerpt ? '<p class="bf-excerpt">\u201c' + esc(item.excerpt) + '\u201d</p>' : '')
      + '<div class="bf-card-foot">'
        + '<div class="bf-card-links">' + primaryAction + detailsLink + '</div>'
        + dismissBtn
      + '</div>'
    + '</article>';
  }

  function renderBonusCompactRow(item, mode) {
    var slugs = bonusSlugsAttr(item);
    var tone = item.tone || 'historical';
    var rightControl = mode === 'dismissed'
      ? (slugs ? '<button type="button" class="bf-btn-quiet" data-extra-action="restoreBonusItem" data-extra-value="' + escAttr(slugs) + '" aria-label="Restore ' + escAttr(item.title) + '">Restore</button>' : '')
      : (slugs ? '<button type="button" class="bf-dismiss-btn" data-extra-action="dismissBonusItem" data-extra-value="' + escAttr(slugs) + '" title="Dismiss from history" aria-label="Dismiss ' + escAttr(item.title) + '">Dismiss</button>' : '');
    var statusText = item.expiryLabel && item.stage === 'expired' ? item.expiryLabel : (item.statusLabel || item.stage || '');

    return '<div class="bf-row">'
      + '<div class="bf-row-main">'
        + '<span class="bf-row-provider">' + esc(item.providerLabel || '') + '</span>'
        + '<span class="bf-badge bf-badge-' + escAttr(tone) + '">' + esc(statusText) + '</span>'
        + '<span class="bf-row-title">' + esc(item.title) + '</span>'
      + '</div>'
      + '<div class="bf-row-meta">'
        + '<span class="bf-row-date">' + esc(item.dateLabel || '') + '</span>'
        + bonusLink('openBonusLink', 'Details', item.slug, 'View on QuotaResets')
        + rightControl
      + '</div>'
    + '</div>';
  }

  function renderBonusFuelTab(view) {
    if (!view.enabled) {
      return '<div class="bf-shell">'
        + '<div class="bf-optin">'
          + '<h3 class="usage-section-title">Bonus Fuel</h3>'
          + '<p class="bf-optin-copy">Optional public announcements of extra, banked, or early quota resets from the third-party QuotaResets feed. Off until you enable it; nothing is requested before then. Enabling lets PromptFuel request one public JSON file from quotaresets.com about every 30 minutes. No usage or account data is sent.</p>'
          + '<p class="bf-caveat">Source: QuotaResets (' + bonusLink('openBonusLink', 'quotaresets.com', 'home') + '). Public announcements only — never proof that your account is eligible.</p>'
          + '<div class="usage-header-actions">' + actionButton('enableBonusFuel', 'Enable Bonus Fuel', '', 'btn-primary') + '</div>'
        + '</div>'
      + '</div>';
    }

    var actionable = Array.isArray(view.actionable) ? view.actionable : (view.offers || []);
    var checkAvailability = Array.isArray(view.checkAvailability) ? view.checkAvailability : [];
    var upcoming = Array.isArray(view.upcoming) ? view.upcoming : [];
    var history = Array.isArray(view.history) ? view.history : (view.recent || []);
    var dismissed = Array.isArray(view.dismissed) ? view.dismissed : [];
    var summary = view.summary || {
      actionableCount: actionable.length,
      checkAvailabilityCount: checkAvailability.length,
      upcomingCount: upcoming.length,
      historyCount: history.length,
      dismissedCount: dismissed.length,
      newCount: 0,
      headline: actionable.length ? (actionable.length + ' potentially available offer(s) to check') : 'No active Bonus Fuel offers right now',
      detail: 'Public announcements only — verify eligibility on your own account.',
      tone: actionable.length ? 'positive' : 'quiet'
    };

    var summaryHtml = '<section class="bf-summary bf-summary-' + escAttr(summary.tone || 'quiet') + '" aria-label="Bonus Fuel summary">'
      + '<div class="bf-summary-main">'
        + '<div class="bf-summary-headline">' + esc(summary.headline) + '</div>'
        + '<div class="bf-summary-detail">' + esc(summary.detail) + '</div>'
        + '<div class="bf-summary-meta">'
          + '<span>' + esc(view.status || '') + '</span>'
          + '<span>Popup alerts ' + (view.notifications ? 'on' : 'off') + '</span>'
          + '<span>Source: ' + bonusLink('openBonusLink', 'QuotaResets', 'home') + '</span>'
        + '</div>'
      + '</div>'
      + '<div class="bf-summary-actions">'
        + actionButton('checkBonusFuel', 'Check now', '', 'btn-secondary')
        + actionButton('openSettings', 'Settings', '', 'btn-secondary')
      + '</div>'
    + '</section>';

    function cardSection(title, subtitle, items) {
      if (!items.length) { return ''; }
      return '<section class="bf-section">'
        + '<div class="bf-section-head">'
          + '<h3 class="bf-section-title">' + esc(title) + ' <span class="bf-count">' + items.length + '</span></h3>'
          + (subtitle ? '<p class="bf-section-sub">' + esc(subtitle) + '</p>' : '')
        + '</div>'
        + '<div class="bf-grid">' + items.map(function (item) { return renderBonusCard(item); }).join('') + '</div>'
      + '</section>';
    }

    var activeSections = cardSection(
        'Potentially available',
        'Active public offers with a stated expiration. Verify eligibility on your provider account.',
        actionable
      )
      + cardSection(
        'Check availability',
        'Reported offers with unstated expiration, unstated eligibility, unestablished reset type, or recent automatic resets.',
        checkAvailability
      )
      + cardSection(
        'Upcoming',
        'Announced future events — unconfirmed until providers publish them.',
        upcoming
      );

    var emptyActiveHtml = !activeSections
      ? '<div class="bf-empty">No active or upcoming announcements for your followed providers right now.</div>'
      : '';

    var historyHtml = history.length
      ? '<details class="bf-disclosure" data-bf-section="history"' + (bonusFuelOpenSections.history ? ' open' : '') + '>'
          + '<summary class="bf-disclosure-summary"><span>History <span class="bf-count">' + history.length + '</span></span><span class="bf-disclosure-hint">Expired, retracted, and past announcements</span></summary>'
          + '<div class="bf-row-list">' + history.map(function (item) { return renderBonusCompactRow(item, 'history'); }).join('') + '</div>'
        + '</details>'
      : '';

    if (!dismissed.length) {
      bonusFuelOpenSections.dismissed = false;
    }
    var dismissedHtml = dismissed.length
      ? '<details class="bf-disclosure" data-bf-section="dismissed"' + (bonusFuelOpenSections.dismissed ? ' open' : '') + '>'
          + '<summary class="bf-disclosure-summary"><span>Dismissed <span class="bf-count">' + dismissed.length + '</span></span><span class="bf-disclosure-hint">Hidden offers you can restore anytime</span></summary>'
          + '<div class="bf-dismissed-bar">' + actionButton('restoreAllBonusItems', 'Restore all (' + dismissed.length + ')', '', 'bf-btn-quiet') + '</div>'
          + '<div class="bf-row-list">' + dismissed.map(function (item) { return renderBonusCompactRow(item, 'dismissed'); }).join('') + '</div>'
        + '</details>'
      : '';

    return '<div class="bf-shell">' + summaryHtml + activeSections + emptyActiveHtml + historyHtml + dismissedHtml + '</div>';
  }

  var extraTabRenderers = {
    refills: function (model) { return model.refills ? renderRefillsTab(model.refills) : ''; },
    bonusFuel: function (model) { return model.bonusFuel ? renderBonusFuelTab(model.bonusFuel) : ''; },
    opencode: function (model) { return model.openCodeTelemetry ? renderOpenCodeTelemetryTab(model.openCodeTelemetry) : ''; }
  };

  /** Tabs that are not per-provider usage replace the usage sections while selected. */
  function renderExtraTab(model, tabKey) {
    var container = byId('usageExtraTab');
    var render = extraTabRenderers[tabKey];
    ['usageGlanceSection', 'usageDetails', 'usageSourceModeControls'].forEach(function (id) {
      var node = byId(id);
      if (node) { node.hidden = Boolean(render); }
    });
    if (!container) { return false; }
    container.hidden = !render;
    container.innerHTML = render ? render(model || {}) : '';
    var actionButtons = container.querySelectorAll ? container.querySelectorAll('[data-extra-action]') : [];
    Array.prototype.slice.call(actionButtons).forEach(function (button) {
      button.addEventListener('click', function () {
        vscode.postMessage({ command: button.getAttribute('data-extra-action'), value: button.getAttribute('data-extra-value') });
      });
    });
    var disclosures = container.querySelectorAll ? container.querySelectorAll('details[data-bf-section]') : [];
    Array.prototype.slice.call(disclosures).forEach(function (details) {
      details.addEventListener('toggle', function () {
        var key = details.getAttribute('data-bf-section');
        if (key) { bonusFuelOpenSections[key] = Boolean(details.open); }
      });
    });
    return Boolean(render);
  }

  function dashboardTabLabel(model, tabKey) {
    var tab = model && model.tabs && model.tabs.find(function(t) { return t && t.key === tabKey; });
    if (tab && tab.label) { return tab.label; }
    if (tabKey === 'claude') { return 'Claude'; }
    if (tabKey === 'codex') { return 'Codex'; }
    if (tabKey === 'antigravity') { return 'Antigravity'; }
    if (tabKey === 'openai') { return 'OpenAI Analytics'; }
    return 'Overview';
  }

  function renderDashboardForSources(ctx) {
    var providers = ctx && ctx.providers || [];
    var cards = byId('usageDashboardCards');
    if (cards) {
      cards.className = 'usage-provider-grid';
      // Overview shows gauges; provider tabs keep the compact rows.
      cards.innerHTML = (ctx.tabKey === 'overview' ? renderGaugeOverview(providers, ctx.remoteGroups) : renderGlanceList(providers)) + renderQuotaIssuesSection(providers);
    }
    renderSourceModeControls(ctx);
    renderAtAGlanceTitle(sectionSourceFromProviderWindows(providers));
    if (ctx && ctx.tabKey === 'antigravity') {
      var detailsEl = byId('usageDetails');
      if (detailsEl) {
        detailsEl.innerHTML = '<section class="usage-details-section">' +
          renderUsageSectionTitle('h4', 'usage-details-section-title', 'Usage History') +
          '<div class="usage-empty">Historical usage analytics are not currently available for Antigravity. Only live quota windows are reported by the Antigravity CLI.</div>' +
        '</section>';
      }
      return;
    }
    renderUsageDetails(ctx && ctx.details, providers);
  }

  function renderSourceModeControls(model) {
    var el = byId('usageSourceModeControls');
    if (el) { el.innerHTML = ''; }
  }

  function renderProviderUnavailable(message, reason) {
    return '<div class="usage-provider-unavailable">' +
      '<div class="usage-provider-unavailable-title">' + esc(message || 'Unavailable') + '</div>' +
      '<div class="usage-provider-unavailable-reason">' + esc(reason || '') + '</div>' +
    '</div>';
  }

  function renderUsageDashboard(model) {
    var cards = byId('usageDashboardCards');
    if (!cards) { return; }
    setUsageLoading(false);

    lastUsageDashboardModel = model;
    renderHistoryProgressNote(model);

    if (model && model.tabs && !extraTabRenderers[currentUsageProviderTab] && !model.tabs.some(function(t) { return t.key === currentUsageProviderTab; })) {
      currentUsageProviderTab = 'overview';
    }

    if ((!model || !model.providers || !model.providers.length) && !extraTabRenderers[currentUsageProviderTab]) {
      currentUsageProviderTab = 'overview';
      syncTabs(model);
      renderRefillRail(model, 'overview');
      cards.className = 'usage-provider-grid';
      renderSourceModeControls(undefined);
      renderAtAGlanceTitle();
      cards.innerHTML = '<div class="usage-empty">No provider usage state is available yet.</div>';
      renderUsageDetails(undefined);
      return;
    }

    renderUsageDashboardSections(model);
  }

  function renderHistoryProgressNote(model) {
    var el = byId('usageHistoryProgressNote');
    if (!el) { return; }
    var note = model && model.historyProgressNote ? String(model.historyProgressNote).trim() : '';
    if (note) {
      el.hidden = false;
      el.textContent = note;
    } else {
      el.hidden = true;
      el.textContent = '';
    }
  }

  function renderGauge(window, label) {
    if (!window || !window.available) {
      return '<div class="usage-gauge"><div class="usage-gauge-head"><span>' + esc(label) + '</span><strong>\u2014</strong></div><div class="usage-progress"></div><div class="muted">No reading</div></div>';
    }
    var remaining = clampPercent(window.remainingPercent);
    var old = window.freshness === 'stale' || window.health === 'stale';
    var reset = window.resetIso ? new Date(window.resetIso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
    return '<div class="usage-gauge' + (old ? ' is-stale' : '') + '"><div class="usage-gauge-head"><span>' + esc(label) + '</span><strong>' + Math.round(remaining) + '% left' + (old ? ' ~' : '') + '</strong></div>'
      + '<div class="usage-progress" role="img" aria-label="' + escAttr(label + ' ' + Math.round(remaining) + ' percent remaining' + (old ? ', stale' : '')) + '"><div class="usage-progress-fill' + (window.level ? ' level-' + escAttr(window.level) : '') + '" style="width:' + remaining + '%"></div></div>'
      + '<div class="muted">' + (reset ? 'Resets ' + esc(reset) : 'No reset time') + '</div></div>';
  }

  function renderGaugeCard(provider) {
    var label = provider.label || (provider.provider === 'claude' ? 'Claude' : 'Codex');
    var windows = provider.windows || [];
    var meters = windows.filter(function (w) { return w.key !== 'sevenDay' && w.key !== 'fiveHour'; });
    var updated = provider.lastUpdatedIso ? new Date(provider.lastUpdatedIso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
    var reserve = meters.map(function (w) { return renderGauge(w, w.label); }).join('')
      + (typeof provider.credits === 'number'
        ? '<div class="usage-gauge-head" title="' + escAttr('Observed ' + creditsObservedClock(provider)) + '"><span>Credits (purchased)</span><strong>' + esc(provider.credits.toFixed(2)) + '</strong><span class="usage-gauge-credits-age">' + esc(creditsObservedText(provider)) + '</span></div>'
        : '');
    return '<article class="usage-gauge-card"><h4>' + esc(label) + '</h4>'
      + renderGauge(glanceWindowByKey(windows, 'fiveHour'), '5h') + renderGauge(glanceWindowByKey(windows, 'sevenDay'), '7d')
      + (reserve ? '<div class="usage-gauge-reserve">' + reserve + '</div>' : '')
      + '<div class="muted">' + (updated ? 'Updated ' + esc(updated) : 'Not updated yet') + (provider.stale ? ' \u00b7 stale' : '') + '</div></article>';
  }

  function renderGaugeOverview(providers, remoteGroups) {
    var html = providers && providers.length
      ? '<div class="usage-gauge-grid">' + providers.map(renderGaugeCard).join('') + '</div>'
      : '<div class="usage-empty">No provider usage state is available yet.</div>';
    (remoteGroups || []).forEach(function (group) {
      if (!group.providers || !group.providers.length) { return; }
      html += '<h4 class="usage-section-title">' + esc(group.machineLabel) + ' (imported' + (group.stale ? ', stale' : '') + ')</h4>'
        + '<div class="usage-gauge-grid">' + group.providers.map(renderGaugeCard).join('') + '</div>';
    });
    return html;
  }

  function renderGlanceList(providers) {
    if (!providers || !providers.length) {
      return '<div class="usage-empty">No provider usage state is available yet.</div>';
    }
    return '<div class="usage-glance-list">' + providers.map(renderGlanceRow).join('') + '</div>';
  }

  function renderGlanceRow(provider) {
    var label = provider.label || (provider.provider === 'claude' ? 'Claude' : 'Codex');
    var windows = provider.windows || [];
    var cells = renderGlanceWindowCells(glanceWindowByKey(windows, 'sevenDay'), '7d') +
      renderGlanceWindowCells(glanceWindowByKey(windows, 'fiveHour'), '5h');
    var meters = windows.filter(function (w) { return w.key !== 'sevenDay' && w.key !== 'fiveHour'; });

    var extraTitle = '';
    var metersHtml = meters.map(function (w) {
      var statusText = !w.available || typeof w.remainingPercent !== 'number'
        ? w.label + ': unavailable'
        : w.label + ': ' + Math.round(w.remainingPercent) + '% left' + (w.health === 'stale' ? ' ~' : '');
      extraTitle += '\n' + statusText + (w.healthDetail ? ' (' + w.healthDetail + ')' : '');
      return '<div class="usage-glance-credits">' + esc(statusText) + '</div>';
    }).join('');

    var creditsTitle = '';
    var creditsHtml = '';
    if (typeof provider.credits === 'number') {
      creditsTitle = '\nCredits (purchased): ' + provider.credits.toFixed(2) + ' cr \u00b7 ' + creditsObservedText(provider);
      creditsHtml = '<div class="usage-glance-credits">' +
        esc(provider.credits.toFixed(2) + ' cr' + (provider.creditsStale ? ' ~' : '')) +
        ' <span class="usage-glance-credits-age">\u00b7 ' + esc(creditsShortAge(provider)) + '</span>' +
      '</div>';
    }

    return '<div class="usage-glance-row" data-glance-row="provider">' +
      '<div class="usage-glance-cell usage-glance-label usage-glance-col-provider" data-glance-col="provider" title="' + escAttr(label + extraTitle + creditsTitle) + '">' + esc(label) + metersHtml + creditsHtml + '</div>' +
      cells +
    '</div>';
  }

  // Credit freshness is independent of quota freshness: the observed time comes from the balance's
  // own observation (creditsObservedAtEpochMs) and the stale flag from the host's shared rule.
  function creditsObservedText(provider) {
    var observedAt = provider.creditsObservedAtEpochMs;
    if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0) {
      return 'observed time unknown' + (provider.creditsStale ? ' \u00b7 stale' : '');
    }
    return 'observed ' + ageTextFromEpochMs(observedAt) + (provider.creditsStale ? ' \u00b7 stale' : '');
  }

  function creditsShortAge(provider) {
    var observedAt = provider.creditsObservedAtEpochMs;
    if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0) { return 'unknown age'; }
    var minutes = Math.round((Date.now() - observedAt) / 60000);
    if (minutes < 1) { return 'now'; }
    if (minutes < 60) { return minutes + 'm'; }
    var hours = Math.round(minutes / 60);
    if (hours < 24) { return hours + 'h'; }
    return Math.round(hours / 24) + 'd';
  }

  function ageTextFromEpochMs(epochMs) {
    var minutes = Math.round((Date.now() - epochMs) / 60000);
    if (minutes < 1) { return 'just now'; }
    if (minutes < 60) { return minutes + 'm ago'; }
    var hours = Math.round(minutes / 60);
    if (hours < 24) { return hours + 'h ago'; }
    return Math.round(hours / 24) + 'd ago';
  }

  function creditsObservedClock(provider) {
    var observedAt = provider.creditsObservedAtEpochMs;
    if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0) { return 'time unknown'; }
    return new Date(observedAt).toLocaleString();
  }

  function glanceWindowByKey(windows, key) {
    for (var i = 0; i < windows.length; i += 1) {
      if (windows[i] && windows[i].key === key) { return windows[i]; }
    }
    return undefined;
  }

  function renderGlanceWindowCells(window, prefix) {
    var label = prefix;
    if (!window) {
      return '<span class="usage-glance-cell usage-glance-win-label usage-glance-col-' + prefix + '-label" data-glance-col="' + prefix + '-label">' + esc(label) + '</span>' +
        '<div class="usage-glance-cell usage-glance-bar-cell usage-glance-col-' + prefix + '-bar" data-glance-col="' + prefix + '-bar"><div class="usage-glance-bar usage-progress"></div></div>' +
        '<span class="usage-glance-cell usage-glance-win-value usage-glance-col-' + prefix + '-percent" data-glance-col="' + prefix + '-percent"></span>' +
        '<span class="usage-glance-cell usage-glance-win-reset usage-glance-col-' + prefix + '-reset" data-glance-col="' + prefix + '-reset"></span>';
    }
    if (!window.available) {
      return '<span class="usage-glance-cell usage-glance-win-label usage-glance-col-' + prefix + '-label" data-glance-col="' + prefix + '-label">' + esc(label) + '</span>' +
        '<div class="usage-glance-cell usage-glance-bar-cell usage-glance-col-' + prefix + '-bar" data-glance-col="' + prefix + '-bar"><div class="usage-glance-bar usage-progress"><div class="usage-progress-fill" style="width:0%"></div></div></div>' +
        '<span class="usage-glance-cell usage-glance-win-value usage-glance-col-' + prefix + '-percent" data-glance-col="' + prefix + '-percent">—</span>' +
        '<span class="usage-glance-cell usage-glance-win-reset usage-glance-col-' + prefix + '-reset" data-glance-col="' + prefix + '-reset"></span>';
    }
    var remaining = clampPercent(window.remainingPercent);
    var levelClass = window.level ? ' level-' + window.level : '';
    var resetTime = window.resetIso
      ? new Date(window.resetIso).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
      : '';

    return '<span class="usage-glance-cell usage-glance-win-label usage-glance-col-' + prefix + '-label" data-glance-col="' + prefix + '-label">' + esc(label) + '</span>' +
      '<div class="usage-glance-cell usage-glance-bar-cell usage-glance-col-' + prefix + '-bar" data-glance-col="' + prefix + '-bar">' +
        '<div class="usage-glance-bar usage-progress"><div class="usage-progress-fill' + levelClass + '" style="width:' + remaining + '%"></div></div>' +
      '</div>' +
      '<span class="usage-glance-cell usage-glance-win-value usage-glance-col-' + prefix + '-percent" data-glance-col="' + prefix + '-percent">' + Math.round(remaining) + '%</span>' +
      '<span class="usage-glance-cell usage-glance-win-reset usage-glance-col-' + prefix + '-reset" data-glance-col="' + prefix + '-reset">' + esc(resetTime) + '</span>';
  }

  function quotaIssuesForProviders(providers) {
    var issues = [];
    (providers || []).forEach(function(provider) {
      var windows = provider && provider.windows || [];
      if (provider && provider.failure) {
        issues.push({
          source: provider.label || (provider.provider === 'claude' ? 'Claude' : 'Codex'),
          window: 'All',
          state: 'failed',
          details: provider.failure.label + '. ' + provider.failure.detail
        });
      }
      ['sevenDay', 'fiveHour'].forEach(function(key) {
        var window = glanceWindowByKey(windows, key);
        if (!window || (window.health !== 'missing' && window.health !== 'stale')) { return; }
        issues.push({
          source: provider.label || (provider.provider === 'claude' ? 'Claude' : 'Codex'),
          window: window.label || (key === 'sevenDay' ? '7d' : '5h'),
          state: window.health,
          details: window.healthDetail || (window.health === 'missing' ? 'Live quota unavailable.' : 'Quota value is stale.')
        });
      });
    });
    return issues;
  }

  function renderQuotaIssuesSection(providers) {
    var issues = quotaIssuesForProviders(providers);
    if (!issues.length) { return ''; }
    return '<section class="usage-dashboard-section quota-issues-section" aria-labelledby="quotaIssuesTitle">' +
      '<div class="usage-section-head"><h3 id="quotaIssuesTitle" class="usage-section-title"><span>Quota issues</span></h3></div>' +
      '<div class="quota-issues-list" role="list">' +
        '<div class="quota-issue-row quota-issue-header" aria-hidden="true"><span>Source</span><span>Window</span><span>State</span><span>Details</span></div>' +
        issues.map(renderQuotaIssueRow).join('') +
      '</div>' +
    '</section>';
  }

  function renderQuotaIssueRow(issue) {
    var label = issue.state === 'missing' ? 'Missing' : issue.state === 'failed' ? 'Not live' : 'Stale';
    return '<div class="quota-issue-row" role="listitem">' +
      '<span class="quota-issue-source" title="' + escAttr(issue.source) + '">' + esc(issue.source) + '</span>' +
      '<span class="quota-issue-window">' + esc(issue.window) + '</span>' +
      '<span class="quota-issue-state ' + issue.state + '">' + label + '</span>' +
      '<span class="quota-issue-details">' + esc(issue.details) + '</span>' +
    '</div>';
  }

  function renderAtAGlanceTitle(source) {
    var title = byId('usageAtAGlanceTitle');
    if (title) {
      title.innerHTML = renderUsageSectionTitle('h3', 'usage-section-title', 'At a glance');
    }
    var copy = byId('usageAtAGlanceCopy');
    if (copy) {
      copy.textContent = 'Current quota window state per provider.';
    }
  }

  function sectionSourceFromProviderWindows(providers) {
    if (!providers || !providers.length) { return undefined; }
    for (var i = 0; i < providers.length; i += 1) {
      var windows = providers[i] && providers[i].windows;
      if (!windows) { continue; }
      for (var j = 0; j < windows.length; j += 1) {
        if (windows[j] && windows[j].source) { return windows[j].source; }
      }
    }
    return undefined;
  }

  function clampPercent(value) {
    var n = Number(value);
    if (!isFinite(n)) { return 0; }
    return Math.max(0, Math.min(100, n));
  }

  // ---------------------------------------------------------------------------
  // OpenAI Analytics tab (provider-reported analytics; separate data source)
  // ---------------------------------------------------------------------------

  var openAiRendered = null;
  var openAiAttributionDayKey = '';
  var openAiAttributionDays = [];

  function renderOpenAiAnalyticsTab(model) {
    var analytics = model && model.openaiAnalytics;
    var unavailableReason = (analytics && analytics.unavailableReason) || 'OpenAI analytics are unavailable.';

    var title = byId('usageAtAGlanceTitle');
    if (title) {
      title.innerHTML = renderUsageSectionTitle('h3', 'usage-section-title', 'OpenAI Analytics');
    }
    var copy = byId('usageAtAGlanceCopy');
    if (copy) {
      copy.textContent = 'Provider-reported usage from ChatGPT analytics endpoints — shown separately from local Codex totals.';
    }
    var controls = byId('usageSourceModeControls');
    if (controls) { controls.innerHTML = ''; }
    var progressNote = byId('usageHistoryProgressNote');
    if (progressNote) { progressNote.hidden = true; }
    hideHistoryTooltip();

    var available = Boolean(analytics && analytics.available);
    var unavailableHtml = '<div class="usage-empty">' + esc(unavailableReason) + '</div>';
    var cards = byId('usageDashboardCards');
    var details = byId('usageDetails');
    if (!available) {
      openAiRendered = null;
      if (cards) {
        cards.className = 'openai-analytics-cards';
        cards.innerHTML = unavailableHtml;
      }
      if (details) { details.innerHTML = unavailableHtml; }
      return;
    }

    // Data updates arrive in the background, so only what changed is rewritten: rebuilding the whole
    // view would close an open dropdown and lose what the user picked.
    var previous = openAiRendered;
    var attribution = openAiAttributionParts(analytics.attributionSection);
    var next = {
      cards: renderOpenAiToolbar(analytics) + renderMetricGrid(analytics.cards, 'No analytics cards available.'),
      slots: {
        clients: renderOpenAiClientsSection(analytics),
        dailyByClient: renderOpenAiDailyByClientSection(analytics),
        daily: renderOpenAiDailySection(analytics),
        allowance: renderOpenAiAllowanceSection(analytics),
        attribution: renderOpenAiAttributionSection(analytics, attribution),
        coverage: renderOpenAiCoverageSection(analytics)
      },
      attribution: attribution
    };
    openAiAttributionDays = analytics.attributionSection.days || [];

    if (cards) {
      cards.className = 'openai-analytics-cards';
      if (!previous || previous.cards !== next.cards) {
        cards.innerHTML = next.cards;
        bindOpenAiRangeButtons(analytics);
      }
    }
    if (!details) { return; }
    openAiRendered = next;

    if (!previous) {
      details.innerHTML = Object.keys(next.slots).map(function(key) {
        return '<div class="openai-analytics-slot" id="openaiSlot-' + key + '">' + next.slots[key] + '</div>';
      }).join('');
      bindOpenAiDaySelect();
      return;
    }

    Object.keys(next.slots).forEach(function(key) {
      if (previous.slots[key] === next.slots[key]) { return; }
      if (key === 'attribution' && patchOpenAiAttribution(previous.attribution, next.attribution)) { return; }
      replaceOpenAiSlot(byId('openaiSlot-' + key), next.slots[key]);
      if (key === 'attribution') { bindOpenAiDaySelect(); }
    });
  }

  function replaceOpenAiSlot(slot, html) {
    if (!slot) { return; }
    var disclosure = slot.querySelector && slot.querySelector('details');
    var wasOpen = Boolean(disclosure && disclosure.open);
    slot.innerHTML = html;
    if (wasOpen) {
      disclosure = slot.querySelector('details');
      if (disclosure) { disclosure.open = true; }
    }
  }

  function renderOpenAiSection(title, copy, bodyHtml) {
    return '<section class="usage-dashboard-section openai-analytics-section">' +
      '<div class="usage-section-head"><div>' +
        renderUsageSectionTitle('h3', 'usage-section-title', title) +
        (copy ? '<p class="usage-section-copy">' + esc(copy) + '</p>' : '') +
      '</div></div>' +
      bodyHtml +
    '</section>';
  }

  function renderOpenAiToolbar(analytics) {
    var parts = [];
    parts.push('<span class="openai-toolbar-item"><span class="openai-toolbar-label">Account</span> ' + esc(analytics.accountLabel || 'ChatGPT account') + '</span>');
    if (analytics.rangeLabel) {
      parts.push('<span class="openai-toolbar-item"><span class="openai-toolbar-label">Range</span> ' + esc(analytics.rangeLabel) + '</span>');
    }
    var freshness = analytics.freshness || 'unavailable';
    var ageLabel = analytics.updatedLabel;
    var freshnessText = esc(analytics.freshnessLabel || 'Unavailable') +
      (ageLabel ? ' · ' + esc(ageLabel) + (ageLabel === 'just now' || ageLabel === 'unknown' ? '' : ' ago') : '');
    parts.push('<span class="openai-freshness openai-freshness-' + escAttr(freshness) + '" title="' + escAttr(analytics.fetchedAtIso || '') + '">' + freshnessText + '</span>');

    var selectedDays = analytics.rangeDays || 7;
    var rangeOptions = [7, 14, 30];
    parts.push('<span class="openai-range-controls" role="group" aria-label="Analytics date range">' +
      rangeOptions.map(function(days) {
        var active = days === selectedDays;
        return '<button type="button" class="openai-range-btn' + (active ? ' active' : '') + '" data-openai-days="' + days + '" aria-pressed="' + (active ? 'true' : 'false') + '">' + days + 'd</button>';
      }).join('') +
    '</span>');

    var html = '<div class="openai-analytics-toolbar">' + parts.join('') + '</div>';
    if (analytics.metadataLines && analytics.metadataLines.length) {
      html += '<div class="openai-analytics-metadata">' + analytics.metadataLines.map(function(line) {
        return '<span class="openai-metadata-line">' + esc(line) + '</span>';
      }).join('') + '</div>';
    }
    return html;
  }

  function openAiCell(value) {
    return '<td>' + esc(value || '—') + '</td>';
  }

  function renderOpenAiUsageTable(section, titleColumn) {
    var isTokens = section.unit === 'tokens';
    var head = isTokens
      ? '<tr><th scope="col">' + esc(titleColumn) + '</th><th scope="col">Total</th><th scope="col">Input</th><th scope="col">Uncached</th><th scope="col">Cached</th><th scope="col">Output</th></tr>'
      : '<tr><th scope="col">' + esc(titleColumn) + '</th><th scope="col">Count</th></tr>';
    var body = section.rows.map(function(row) {
      var cells = isTokens
        ? openAiCell(row.total) + openAiCell(row.input) + openAiCell(row.uncached) + openAiCell(row.cached) + openAiCell(row.output)
        : openAiCell(row.count);
      return '<tr><th scope="row" title="' + escAttr(row.client) + '">' + esc(row.label) + '</th>' + cells + '</tr>';
    }).join('');
    var foot = isTokens
      ? '<tfoot><tr><th scope="row">Total</th><td>' + esc(section.totalLabel) + '</td><td colspan="4"></td></tr></tfoot>'
      : '<tfoot><tr><th scope="row">Total</th><td>' + esc(section.totalLabel) + '</td></tr></tfoot>';
    return '<div class="openai-table-wrap"><table class="openai-table"><thead>' + head + '</thead><tbody>' + body + '</tbody>' + foot + '</table></div>';
  }

  function renderOpenAiClientsSection(analytics) {
    var section = analytics.clientsSection;
    var body;
    if (!section.available || !section.rows.length) {
      body = '<div class="usage-empty">' + esc(section.reason || 'No provider-reported usage rows for this range.') + '</div>';
    } else {
      var maxClient = Math.max.apply(null, section.rows.map(function(row) { return row.chartValue || 0; }));
      var distribution = maxClient > 0 ? section.rows.filter(function(row) { return row.chartValue !== undefined; }).map(function(row) {
        return '<div class="openai-attribution-entry"><span class="openai-attribution-label">' + esc(row.label) + '</span>' +
          '<span class="openai-attribution-bar" aria-hidden="true"><span class="openai-attribution-fill" style="width:' + Math.max(0, Math.min(100, row.chartValue / maxClient * 100)) + '%"></span></span>' +
          '<span class="openai-attribution-value">' + esc(row.total) + '</span></div>';
      }).join('') : '';
      var composition = analytics.composition || [];
      var compositionMax = Math.max.apply(null, composition.map(function(item) { return item.value; }).concat([0]));
      var compositionHtml = compositionMax > 0 ? '<h4>Token composition</h4>' + composition.map(function(item) {
        return '<div class="openai-attribution-entry"><span class="openai-attribution-label">' + esc(item.label) + '</span><span class="openai-attribution-bar" aria-hidden="true"><span class="openai-attribution-fill" style="width:' + (item.value / compositionMax * 100) + '%"></span></span><span class="openai-attribution-value">' + esc(item.valueLabel) + '</span></div>';
      }).join('') : '';
      body = distribution + compositionHtml + renderOpenAiUsageTable(section, 'Client') +
        '<p class="openai-section-note">Provider-reported absolute ' +
        (section.unit === 'tokens' ? 'token counts' : 'counts') +
        ' by reported client (ChatGPT Web/Mobile Work vs Codex and others), from the workspace usage endpoint. Shown separately from local Codex session totals — never added to them.</p>';
    }
    return renderOpenAiSection('Usage by client', 'Token consumption by the client the provider attributes it to.', body);
  }

  function renderOpenAiDailyByClientSection(analytics) {
    var section = analytics.dailyByClientSection;
    if (!section) { return ''; }
    var body;
    if (!section.available || !section.rows.length) {
      body = '<div class="usage-empty">' + esc(section.reason || 'No daily token usage rows for this range.') + '</div>';
    } else {
      body = renderOpenAiUsageTable(section, 'Client') +
        '<p class="openai-section-note">From the daily-token-usage-breakdown endpoint. These rows are never summed with the workspace usage totals above.</p>';
    }
    return renderOpenAiSection('Daily token usage', 'Provider-reported absolute usage from the daily token breakdown endpoint.', body);
  }

  function renderOpenAiDailySection(analytics) {
    var section = analytics.dailySection;
    var body;
    if (!section.available || !section.points.length) {
      body = '<div class="usage-empty">' + esc(section.reason || 'No provider-reported daily usage for this range.') + '</div>';
    } else {
      var max = section.maxValue || 0;
      var clients = [];
      section.points.forEach(function(point) { (point.clients || []).forEach(function(client) { if (!clients.some(function(c) { return c.client === client.client; })) { clients.push(client); } }); });
      clients.sort(function(a, b) { return a.client.localeCompare(b.client); });
      var colors = ['#4c9ed9', '#a779d1', '#48a888', '#d6a94d', '#d77878', '#73b9b6', '#b99774', '#9c9cbd'];
      var bars = section.points.map(function(point) {
        var height = point.isEmpty ? 0 : (max > 0 ? Math.max(2, Math.round((point.value / max) * 100)) : 3);
        var tip = point.label + ': ' + point.valueLabel + (point.clients.length ? ' — ' + point.clients.map(function(c) { return c.label + ': ' + c.valueLabel; }).join(', ') : '');
        var fill = point.clients.length && point.value > 0 ? point.clients.map(function(client) {
          var index = clients.findIndex(function(c) { return c.client === client.client; });
          return '<span style="display:block;height:' + (client.value / point.value * 100) + '%;background:' + colors[index % colors.length] + '"></span>';
        }).join('') : '';
        return '<div class="openai-daily-bar' + (point.isEmpty ? ' empty' : '') + '" title="' + escAttr(tip) + '" aria-label="' + escAttr(tip) + '">' +
          '<div class="openai-daily-fill" style="height:' + height + '%">' + fill + '</div>' +
        '</div>';
      }).join('');
      var firstLabel = section.points[0].label;
      var lastLabel = section.points[section.points.length - 1].label;
      body = '<div class="openai-daily-chart" role="img" aria-label="Provider-reported daily usage chart">' + bars + '</div>' +
        '<div class="openai-daily-axis"><span>' + esc(firstLabel) + '</span><span>' + esc(lastLabel) + '</span></div>' +
        (clients.length ? '<p class="openai-section-note">' + clients.map(function(client, index) { return '<span style="color:' + colors[index % colors.length] + '">■</span> ' + esc(client.label); }).join(' &nbsp; ') + '. Unattributed daily totals use the default bar color.</p>' : '') +
        '<p class="openai-section-note">Range total ' + esc(section.totalLabel) + ' across ' + section.activeDays + ' active day' + (section.activeDays === 1 ? '' : 's') + '.</p>';
    }
    return renderOpenAiSection('Daily tokens', "Provider-reported token totals for each day. Tokens don't map directly to allowance used, so these proportions can differ from Attribution below.", body);
  }

  function renderOpenAiAllowanceSection(analytics) {
    var section = analytics.allowanceSection;
    var body;
    if (!section.available || !section.windows.length) {
      body = '<div class="usage-empty">' + esc(section.reason || 'No allowance history was reported for this range.') + '</div>';
    } else {
      var rows = section.windows.map(function(window) {
        var credits = window.creditsLabel ? '<span class="openai-credits">' + esc(window.creditsLabel) + '</span>' : '';
        return '<tr>' +
          '<th scope="row">' + esc(window.label) + '</th>' +
          '<td>' + esc(window.usedLabel) + '</td>' +
          '<td>' + esc(window.resetLabel || '—') + '</td>' +
          '<td>' + esc(window.observedLabel || '—') + '</td>' +
          '<td>' + credits + '</td>' +
        '</tr>';
      }).join('');
      body = '<details><summary>Show ' + section.windows.length + ' historical periods</summary><div class="openai-table-wrap"><table class="openai-table">' +
        '<thead><tr><th scope="col">Window</th><th scope="col">Used</th><th scope="col">Period ends</th><th scope="col">Period starts</th><th scope="col">Credits</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
      '</table></div></details>' +
      '<p class="openai-section-note">Historical 5h and weekly allowance as reported by the provider. Percentages can exceed 100% when the provider reports overage. Credits are provider-reported credits, not currency.</p>';
    }
    return renderOpenAiSection('Allowance history', 'Historical 5h/weekly allowance periods as reported by the provider. These are not the current allowance; see the allowance cards above.', body);
  }

  function renderOpenAiAttributionBreakdowns(breakdowns) {
    return (breakdowns || []).map(function(breakdown) {
      var entries = breakdown.entries.map(function(entry) {
        return '<div class="openai-attribution-entry">' +
          '<span class="openai-attribution-label" title="' + escAttr(entry.id) + '">' + esc(entry.label) + '</span>' +
          '<span class="openai-attribution-bar" aria-hidden="true"><span class="openai-attribution-fill" style="width:' + entry.barPercent + '%"></span></span>' +
          '<span class="openai-attribution-value">' + esc(entry.percentLabel) + '</span>' +
        '</div>';
      }).join('');
      return '<div class="openai-attribution-dimension">' +
        '<div class="openai-attribution-dimension-title">' + esc(breakdown.label) + '</div>' +
        entries +
      '</div>';
    }).join('');
  }

  // The pieces of the attribution section that change with data. The selected day is kept across
  // updates; the latest day is chosen only on first display or once the selected one is gone.
  function openAiAttributionParts(section) {
    var days = (section && section.available && section.days) || [];
    if (!days.length) {
      return { days: 0, options: '', body: '', range: '' };
    }
    var selected = openAiAttributionDay(days, openAiAttributionDayKey) || days[days.length - 1];
    openAiAttributionDayKey = selected.dateKey;
    var options = '';
    for (var i = days.length - 1; i >= 0; i -= 1) {
      options += '<option value="' + escAttr(days[i].dateKey) + '">' + esc(days[i].label) + '</option>';
    }
    return {
      days: days.length,
      options: options,
      body: renderOpenAiAttributionBreakdowns(selected.breakdowns),
      range: ''
    };
  }

  function openAiAttributionDay(days, dateKey) {
    return days.filter(function(day) { return day.dateKey === dateKey; })[0];
  }

  function renderOpenAiAttributionSection(analytics, parts) {
    var section = analytics.attributionSection;
    if (!section.available) {
      return renderOpenAiSection('Attribution', 'Relative usage attribution as reported by the provider.',
        '<div class="usage-empty">' + esc(section.reason || 'No attribution breakdowns were reported for this range.') + '</div>');
    }

    parts.range = section.rangeBreakdowns.length
      ? '<div class="openai-attribution-range"><div class="openai-attribution-dimension-title">Range</div>' +
        renderOpenAiAttributionBreakdowns(section.rangeBreakdowns) + '</div>'
      : '';

    var body = '';
    if (parts.days > 1) {
      body += '<div class="openai-attribution-day-controls">' +
        '<label for="openaiAttributionDay">Day</label>' +
        '<select id="openaiAttributionDay">' + parts.options + '</select>' +
      '</div>';
    }
    if (parts.days) {
      body += '<div id="openaiAttributionBody">' + parts.body + '</div>';
    }
    body += '<div id="openaiAttributionRange">' + parts.range + '</div>';
    var note = section.note + (parts.days ? ' Daily shares are not combined into range shares.' : '');
    body += '<p class="openai-section-note">' + esc(note) + '</p>';
    return renderOpenAiSection('Attribution', 'Relative attribution by surface, model, feature, thread source, and turn trigger.', body);
  }

  // Updates the attribution section around its existing Day control. Returns false when the control
  // itself has to appear or disappear, which needs the whole section.
  function patchOpenAiAttribution(previous, next) {
    if (previous.days < 2 || next.days < 2) { return false; }
    var select = byId('openaiAttributionDay');
    var body = byId('openaiAttributionBody');
    var range = byId('openaiAttributionRange');
    if (!select || !body || !range) { return false; }
    if (previous.options !== next.options) {
      select.innerHTML = next.options;
      select.value = openAiAttributionDayKey;
    }
    if (previous.body !== next.body) { body.innerHTML = next.body; }
    if (previous.range !== next.range) { range.innerHTML = next.range; }
    return true;
  }

  function renderOpenAiCoverageSection(analytics) {
    var endpoints = analytics.endpoints || [];
    if (!endpoints.length) { return ''; }
    var rows = endpoints.map(function(endpoint) {
      var detail = endpoint.message ? '<span class="openai-endpoint-message">' + esc(endpoint.message) + '</span>' : '';
      return '<div class="openai-endpoint-row">' +
        '<span class="openai-endpoint-label">' + esc(endpoint.label) + '</span>' +
        '<span class="openai-endpoint-status openai-endpoint-' + escAttr(endpoint.status) + '">' + esc(endpoint.statusLabel) + '</span>' +
        detail +
      '</div>';
    }).join('');
    var body = '<div class="openai-endpoint-list">' + rows + '</div>' +
      '<p class="openai-section-note">Status of the three unofficial analytics endpoints. A failed endpoint never affects the Codex or Claude dashboards.</p>';
    return renderOpenAiSection('Coverage', 'Per-endpoint result for the last analytics fetch.', body);
  }

  function bindOpenAiRangeButtons(analytics) {
    var rangeButtons = document.querySelectorAll('.openai-range-btn');
    Array.prototype.forEach.call(rangeButtons, function(button) {
      button.addEventListener('click', function() {
        var days = Number(button.getAttribute('data-openai-days'));
        if (!days || days === (analytics.rangeDays || 7)) { return; }
        setUsageLoading(true);
        setUsageRefreshStatus('Refreshing OpenAI analytics…');
        vscode.postMessage({ command: 'refreshOpenAiAnalytics', days: days });
      });
    });
  }

  // The control outlives data updates, so its handler reads the current days rather than closing over them.
  function bindOpenAiDaySelect() {
    var daySelect = byId('openaiAttributionDay');
    if (!daySelect) { return; }
    daySelect.value = openAiAttributionDayKey;
    daySelect.addEventListener('change', function() {
      var day = openAiAttributionDay(openAiAttributionDays, daySelect.value);
      var target = byId('openaiAttributionBody');
      if (day && target) {
        openAiAttributionDayKey = day.dateKey;
        var html = renderOpenAiAttributionBreakdowns(day.breakdowns);
        target.innerHTML = html;
        // Keep the record of what is on screen current, or the next update can be skipped as unchanged.
        if (openAiRendered) {
          openAiRendered.attribution.body = html;
          openAiRendered.slots.attribution = null;
        }
      }
    });
  }

  // Init
  var settingsBtn = byId('settingsBtn');
  if (settingsBtn) {
    settingsBtn.addEventListener('click', function () {
      vscode.postMessage({ command: 'openSettings' });
    });
  }

  var agentInstructionsBtn = byId('agentInstructionsBtn');
  if (agentInstructionsBtn) {
    agentInstructionsBtn.addEventListener('click', function () {
      vscode.postMessage({ command: 'openAgentInstructions' });
    });
  }

  var refreshUsageBtn = byId('refreshUsageBtn');
  if (refreshUsageBtn) {
    refreshUsageBtn.addEventListener('click', requestUsageRefresh);
  }

  setupTabs();

  window.addEventListener('message', function(event) {
    var msg = event.data;
    if (msg.command === 'focusTab') {
      activateProviderTab(msg.tab === 'refills' || msg.tab === 'bonusFuel' ? msg.tab : 'overview');
    } else if (msg.command === 'refreshUsageStarted') {
      setUsageRefreshStatus('Refreshing usage…');
      setUsageLoading(true);
    } else if (msg.command === 'refreshUsageResult') {
      setUsageLoading(false);
      if (msg.success) {
        var refreshedAt = msg.refreshedAtIso ? new Date(msg.refreshedAtIso).toLocaleTimeString() : 'now';
        setUsageRefreshStatus('Usage refreshed at ' + refreshedAt + '. Status bar values were updated.');
      } else {
        setUsageRefreshStatus('Usage refresh failed. Existing status bar values were left unchanged.');
      }
    } else if (msg.command === 'usageDashboardModel') {
      renderUsageDashboard(msg.model);
    } else if (msg.command === 'usageDashboardModelError') {
      setUsageLoading(false);
      setUsageRefreshStatus('Usage dashboard model could not be rendered: ' + esc(msg.error || 'unknown error'));
    }
  });
})();
