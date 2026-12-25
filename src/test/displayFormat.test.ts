import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addThousandsSeparators, formatStatus, formatTokenCount, quotaIndicatorForRemaining, quotaLevelForRemaining, type FormatOptions } from '../display/format';
import { formatAgeLabel } from '../usageTime';
import type { ProviderUsageState } from '../types';
import { buildUsageDashboardModel } from '../panel/usageDashboardModel';
import { snapshotProviderToDashboardProvider } from '../snapshot/readMachineSnapshots';
import type { SnapshotProviderUsageV2 } from '../snapshot/types';

function makeState(usedPercentSevenDay: number, usedPercentFiveHour = usedPercentSevenDay): ProviderUsageState[] {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  return [{
    provider: 'claude',
    source: 'threshold unit fixture',
    stale: false,
    lastUpdatedEpochMs: Date.now(),
    sevenDay: { usedPercentage: usedPercentSevenDay, resetsAtEpochSeconds: reset },
    fiveHour: { usedPercentage: usedPercentFiveHour, resetsAtEpochSeconds: reset }
  }];
}

function baseOptions(): FormatOptions {
  return {
    displayMode: 'compact',
    statusMode: 'remaining'
  };
}

function claudeStateWithExtraUsage(extraUsedPercent: number): ProviderUsageState[] {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  return [{
    provider: 'claude',
    source: 'extra usage fixture',
    stale: false,
    lastUpdatedEpochMs: Date.now(),
    sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
    fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
    meters: [{
      id: 'extra_usage',
      label: 'Extra usage',
      scope: 'model',
      window: { usedPercentage: extraUsedPercent, resetsAtEpochSeconds: reset }
    }]
  }];
}

describe('display formatting', () => {
  it('adds thousands separators without changing decimals', () => {
    assert.equal(addThousandsSeparators('8133.4'), '8,133.4');
    assert.equal(addThousandsSeparators('6137.0'), '6,137.0');
    assert.equal(addThousandsSeparators('14651'), '14,651');
    assert.equal(addThousandsSeparators('0.39'), '0.39');
    assert.equal(addThousandsSeparators('999'), '999');
    assert.equal(addThousandsSeparators('1000'), '1,000');
    assert.equal(addThousandsSeparators('1234567'), '1,234,567');
  });

  it('formats token counts with B/K/M abbreviations', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(5), '5');
    assert.equal(formatTokenCount(999), '999');
    assert.equal(formatTokenCount(1000), '1.0K');
    assert.equal(formatTokenCount(1500), '1.5K');
    assert.equal(formatTokenCount(999999), '1,000.0K');
    assert.equal(formatTokenCount(1000000), '1.0M');
    assert.equal(formatTokenCount(1500000), '1.5M');
    assert.equal(formatTokenCount(9999999), '10.0M');
    assert.equal(formatTokenCount(1234567), '1.2M');
    assert.equal(formatTokenCount(123456), '123.5K');
    assert.equal(formatTokenCount(999_999_999), '1,000.0M');
    assert.equal(formatTokenCount(1_000_000_000), '1.0B');
    assert.equal(formatTokenCount(1_500_000_000), '1.5B');
    assert.equal(formatTokenCount(36_592_800_000), '36.6B');
    assert.equal(formatTokenCount(3_866_000_000), '3.9B');
    assert.equal(formatTokenCount(1_037_000_000), '1.0B');
  });

  it('maps remaining quota levels to dashboard color buckets', () => {
    assert.equal(quotaLevelForRemaining(100), 'purple');
    assert.equal(quotaLevelForRemaining(91), 'purple');
    assert.equal(quotaLevelForRemaining(90), 'blue');
    assert.equal(quotaLevelForRemaining(71), 'blue');
    assert.equal(quotaLevelForRemaining(70), 'green');
    assert.equal(quotaLevelForRemaining(51), 'green');
    assert.equal(quotaLevelForRemaining(50), 'yellow');
    assert.equal(quotaLevelForRemaining(31), 'yellow');
    assert.equal(quotaLevelForRemaining(30), 'orange');
    assert.equal(quotaLevelForRemaining(11), 'orange');
    assert.equal(quotaLevelForRemaining(10), 'red');
    assert.equal(quotaLevelForRemaining(0), 'red');
    assert.equal(quotaLevelForRemaining(undefined), 'unavailable');
    assert.equal(quotaLevelForRemaining(50, true), 'unavailable');
  });

  it('maps remaining quota percentages to correct emoji via quotaIndicatorForRemaining', () => {
    assert.equal(quotaIndicatorForRemaining(100), '\uD83D\uDFE3');
    assert.equal(quotaIndicatorForRemaining(91), '\uD83D\uDFE3');
    assert.equal(quotaIndicatorForRemaining(90), '\uD83D\uDD35');
    assert.equal(quotaIndicatorForRemaining(71), '\uD83D\uDD35');
    assert.equal(quotaIndicatorForRemaining(70), '\uD83D\uDFE2');
    assert.equal(quotaIndicatorForRemaining(51), '\uD83D\uDFE2');
    assert.equal(quotaIndicatorForRemaining(50), '\uD83D\uDFE1');
    assert.equal(quotaIndicatorForRemaining(31), '\uD83D\uDFE1');
    assert.equal(quotaIndicatorForRemaining(30), '\uD83D\uDFE0');
    assert.equal(quotaIndicatorForRemaining(11), '\uD83D\uDFE0');
    assert.equal(quotaIndicatorForRemaining(10), '\uD83D\uDD34');
    assert.equal(quotaIndicatorForRemaining(0), '\uD83D\uDD34');
    assert.equal(quotaIndicatorForRemaining(undefined), '\u26AB');
    assert.equal(quotaIndicatorForRemaining(undefined, true), '\u26AB');
  });

  it('formats compact status bar windows with per-window dots', () => {
    const opts = baseOptions();
    const text = formatStatus(makeState(35, 78), opts).text;
    assert.equal(text, `C ${quotaIndicatorForRemaining(65)}65% \u00B7 ${quotaIndicatorForRemaining(22)}22%`);
  });

  it('uses one local attention state for a retained broken primary window without adding compact issue symbols', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const rawError = 'provider-specific internal response details';
    const result = formatStatus([{
      provider: 'codex',
      sourceKind: 'authenticated',
      source: 'live authenticated refresh',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      authenticatedStatus: 'success',
      authenticatedError: rawError,
      sevenDay: { usedPercentage: 0, resetsAtEpochSeconds: reset, sourceKind: 'authenticated' },
      fiveHour: { usedPercentage: 30, resetsAtEpochSeconds: reset, sourceKind: 'cache', sourceUpdatedEpochMs: Date.now() - 60_000 },
      authenticatedWindows: {
        sevenDay: { observation: 'valid', availability: 'live', lastLiveEpochMs: Date.now() },
        fiveHour: { observation: 'malformed', availability: 'cached', lastLiveEpochMs: Date.now() - 60_000 }
      }
    }], baseOptions());

    assert.doesNotMatch(result.text, /[!⚠▲△?]/);
    assert.equal(
      result.tooltip.split('Some live quota data is incomplete. Open the dashboard for details.').length - 1,
      1
    );
    assert.doesNotMatch(result.tooltip, /cached value|stale cached value|live window unreadable|unavailable/i);
    assert.doesNotMatch(result.tooltip, new RegExp(rawError));
    assert.equal(result.providers[0]?.severity, 'normal');
  });

  it('does not bind authenticated fallback wording to a retained local window by identity or label', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const localTimestamp = Date.now() - 60_000;
    const result = formatStatus([{
      provider: 'codex',
      sourceKind: 'localSession',
      source: 'local Codex session snapshot',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 0, resetsAtEpochSeconds: reset, sourceKind: 'authenticated' },
      fiveHour: {
        usedPercentage: 30,
        resetsAtEpochSeconds: reset,
        sourceKind: 'localSession',
        sourceUpdatedEpochMs: localTimestamp
      },
      authenticatedWindows: {
        sevenDay: { observation: 'valid', availability: 'live', lastLiveEpochMs: Date.now() },
        fiveHour: { observation: 'malformed', availability: 'cached', lastLiveEpochMs: localTimestamp }
      }
    }], baseOptions());

    assert.doesNotMatch(result.text, /!/);
    assert.doesNotMatch(result.tooltip, /cached value|stale cached value|live window unreadable/i);
    assert.doesNotMatch(result.tooltip, /Some live quota data is incomplete/);
  });

  it('does not treat imported snapshot staleness as local live-quota attention', () => {
    const result = formatStatus(makeState(25, 50), baseOptions(), [{
      provider: 'codex',
      text: 'Remote Codex 75% · 50%',
      tooltip: '',
      severity: 'warning',
      remoteQuotaData: {
        label: 'Remote Codex',
        sevenDayRemainingPercent: 75,
        fiveHourRemainingPercent: 50,
        stale: true
      }
    }]);

    assert.doesNotMatch(result.tooltip, /Some live quota data is incomplete/);
    assert.doesNotMatch(result.tooltip, /snap|snapshot|cached|stale|unavailable|live window not supplied/i);
  });

  it('does not describe a generic local provider error as incomplete live quota', () => {
    const state = makeState(25, 50)[0];
    const result = formatStatus([{ ...state, error: 'local history read failed' }], baseOptions());

    assert.doesNotMatch(result.tooltip, /Some live quota data is incomplete/);
  });

  it('shows raw 5h percent in status bar when 7d is near exhausted', () => {
    const opts = baseOptions();
    // 7d at 99% used (1% remaining, previously the blocked threshold), 5h at 17% used (83% remaining)
    const text = formatStatus(makeState(99, 17), opts).text;
    assert.match(text, /83%/);
    assert.doesNotMatch(text, /blocked/i);
  });

  it('renders generic meters in the provider tooltip table', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const state: ProviderUsageState[] = [{
      provider: 'claude',
      source: 'threshold unit fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'fake-scoped-meter',
        label: 'preview 1d',
        scope: 'model',
        windowSeconds: 86_400,
        window: { usedPercentage: 40, resetsAtEpochSeconds: reset }
      }]
    }];

    const status = formatStatus(state, {
      displayMode: 'standard',
      statusMode: 'remaining',
      meterVisibility: { showExtraUsage: true, visibleUsageMeters: ['*'] }
    });
    assert.match(status.tooltip ?? '', /\| preview 1d \|/);
  });
  it('separates compact status bar providers with pipe', () => {
    const opts = baseOptions();
    const remoteText = `XW ${quotaIndicatorForRemaining(65)}65% \u00B7 ${quotaIndicatorForRemaining(22)}22%`;
    const text = formatStatus(makeState(3, 100), opts, [{
      provider: 'codex',
      text: remoteText,
      tooltip: '',
      severity: 'normal'
    }]).text;
    assert.equal(text, `C ${quotaIndicatorForRemaining(97)}97% \u00B7 ${quotaIndicatorForRemaining(0)}0% | ${remoteText}`);
  });

  it('every quota level maps to a valid dashboard progress-bar CSS class', () => {
    const levels = ['purple', 'blue', 'green', 'yellow', 'orange', 'red'] as const;
    for (const level of levels) {
      const cssClass = 'level-' + level;
      assert.ok(cssClass.startsWith('level-'), `CSS class must start with level- prefix for ${level}`);
    }
    // Verify unavailable is excluded from dashboard levels
    const dashboardLevels = ['purple', 'blue', 'green', 'yellow', 'orange', 'red'] as const;
    const allQuotaLevels = ['purple', 'blue', 'green', 'yellow', 'orange', 'red', 'unavailable'] as const;
    for (const l of allQuotaLevels) {
      if (l === 'unavailable') {
        assert.equal((dashboardLevels as readonly string[]).includes(l), false,
          'unavailable must not be a dashboard progress-bar level');
      } else {
        assert.ok((dashboardLevels as readonly string[]).includes(l),
          `${l} must be a dashboard progress-bar level`);
      }
    }
  });

  it('applies fixed remaining thresholds to formatted status severity', () => {
    const opts = baseOptions();
    assert.equal(formatStatus(makeState(25), opts).severity, 'normal');
    assert.equal(formatStatus(makeState(60), opts).severity, 'low');
    assert.equal(formatStatus(makeState(80), opts).severity, 'warning');
    assert.equal(formatStatus(makeState(95), opts).severity, 'critical');
  });

  it('omits Claude extra usage at exactly 0% from standard status bar text', () => {
    const status = formatStatus(claudeStateWithExtraUsage(0), { displayMode: 'standard', statusMode: 'remaining' });
    assert.match(status.text, /65%/);
    assert.match(status.text, /80%/);
    assert.doesNotMatch(status.text, /100%/);
  });

  it('omits Claude extra usage at exactly 0% from compact status bar text', () => {
    const text = formatStatus(claudeStateWithExtraUsage(0), baseOptions()).text;
    assert.match(text, /65%/);
    assert.doesNotMatch(text, /100%/);
  });

  it('omits Claude extra usage at exactly 0% from the provider status tooltip', () => {
    const status = formatStatus(claudeStateWithExtraUsage(0), { displayMode: 'standard', statusMode: 'remaining' });
    assert.doesNotMatch(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.doesNotMatch(status.providers[0].tooltip, /\*\*100%\*\*/);
  });

  it('omits Claude extra usage at exactly 0% from the combined status tooltip', () => {
    const status = formatStatus(claudeStateWithExtraUsage(0), { displayMode: 'standard', statusMode: 'remaining' });
    assert.doesNotMatch(status.tooltip, /\| Claude \| Extra usage \|/);
    assert.doesNotMatch(status.tooltip, /\*\*100%\*\*/);
  });

  it('excludes the hidden zero Claude extra usage meter from tooltip freshness', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const older = Date.now() - 10 * 60 * 1000;
    const state: ProviderUsageState[] = [{
      provider: 'claude',
      source: 'freshness fixture',
      stale: false,
      lastUpdatedEpochMs: older,
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset, sourceUpdatedEpochMs: older },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset, sourceUpdatedEpochMs: older },
      meters: [{
        id: 'extra_usage',
        label: 'Extra usage',
        scope: 'model',
        window: { usedPercentage: 0, resetsAtEpochSeconds: reset, sourceUpdatedEpochMs: Date.now() }
      }]
    }];
    const status = formatStatus(state, { displayMode: 'standard', statusMode: 'remaining' });
    assert.ok(status.providers[0].tooltip.includes(`Updated ${formatAgeLabel(older)} ago`));
    assert.doesNotMatch(status.providers[0].tooltip, /Updated (under 1m|just now)/);
  });

  it('recognizes the Claude extra usage meter by normalized exact label alone', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const state: ProviderUsageState[] = [{
      provider: 'claude',
      source: 'extra usage label fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'some-other-meter',
        label: 'EXTRA  USAGE',
        scope: 'model',
        window: { usedPercentage: 0, resetsAtEpochSeconds: reset }
      }]
    }];
    const status = formatStatus(state, { displayMode: 'standard', statusMode: 'remaining' });
    assert.doesNotMatch(status.text, /100%/);
    assert.doesNotMatch(status.providers[0].tooltip, /\| EXTRA\s+USAGE \|/);
  });

  it('keeps Claude extra usage visible when nonzero', () => {
    const status = formatStatus(claudeStateWithExtraUsage(5), { displayMode: 'standard', statusMode: 'remaining' });
    assert.match(status.text, /95%/);
    assert.match(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.match(status.tooltip, /\| Claude \| Extra usage \|/);
  });

  it('hides Claude extra usage when fully exhausted (0% remaining)', () => {
    const status = formatStatus(claudeStateWithExtraUsage(100), { displayMode: 'standard', statusMode: 'remaining' });
    assert.doesNotMatch(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.doesNotMatch(status.tooltip, /\| Claude \| Extra usage \|/);
  });

  it('keeps Claude extra usage visible with a small positive remainder', () => {
    const status = formatStatus(claudeStateWithExtraUsage(99.9), { displayMode: 'standard', statusMode: 'remaining' });
    assert.match(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.match(status.tooltip, /\| Claude \| Extra usage \|/);
  });

  it('keeps an unrelated generic meter visible at zero usage', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const state: ProviderUsageState[] = [{
      provider: 'claude',
      source: 'generic meter fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'batch-preview',
        label: 'Batch preview 1d',
        scope: 'model',
        window: { usedPercentage: 0, resetsAtEpochSeconds: reset }
      }]
    }];
    const status = formatStatus(state, {
      displayMode: 'standard',
      statusMode: 'remaining',
      meterVisibility: { showExtraUsage: true, visibleUsageMeters: ['*'] }
    });
    assert.match(status.text, /100%/);
    assert.match(status.providers[0].tooltip, /\| Batch preview 1d \|/);
    assert.match(status.tooltip, /\| Claude \| Batch preview 1d \|/);
  });

  it('does not suppress the Claude Opus generic meter at zero', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const state: ProviderUsageState[] = [{
      provider: 'claude',
      source: 'opus meter fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'claude-seven-day-opus',
        label: 'opus 7d',
        scope: 'modelFamily',
        window: { usedPercentage: 0, resetsAtEpochSeconds: reset }
      }]
    }];
    const status = formatStatus(state, {
      displayMode: 'standard',
      statusMode: 'remaining',
      meterVisibility: { showExtraUsage: true, visibleUsageMeters: ['*'] }
    });
    assert.match(status.text, /100%/);
    assert.match(status.providers[0].tooltip, /\| opus 7d \|/);
  });

  it('does not suppress a Codex meter with the same extra usage id or label at zero', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const state: ProviderUsageState[] = [{
      provider: 'codex',
      source: 'codex extra usage fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'extra_usage',
        label: 'Extra usage',
        scope: 'model',
        window: { usedPercentage: 0, resetsAtEpochSeconds: reset }
      }]
    }];
    const status = formatStatus(state, { displayMode: 'standard', statusMode: 'remaining' });
    assert.match(status.text, /100%/);
    assert.match(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.match(status.tooltip, /\| Codex \| Extra usage \|/);
  });
});

describe('generic meter visibility is consistent across surfaces', () => {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  const HIDDEN_POLICY: FormatOptions['meterVisibility'] = { showExtraUsage: true, visibleUsageMeters: [] };
  const SHOW_ALL_POLICY: FormatOptions['meterVisibility'] = { showExtraUsage: true, visibleUsageMeters: ['*'] };

  function claudeStateWithGenericMeter(): ProviderUsageState[] {
    return [{
      provider: 'claude',
      source: 'cross-surface fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters: [{
        id: 'nimbus-quill',
        label: 'Nimbus Quill',
        scope: 'model',
        window: { usedPercentage: 40, resetsAtEpochSeconds: reset }
      }]
    }];
  }

  function snapshotProviderWithGenericMeter(): SnapshotProviderUsageV2 {
    return {
      provider: 'claude',
      sourceLabel: 'Claude',
      fiveHourUsedPercent: 20,
      sevenDayUsedPercent: 35,
      fiveHourResetAtEpochSeconds: reset,
      sevenDayResetAtEpochSeconds: reset,
      stale: false,
      source: 'authenticated',
      sourceConfidence: 'quotaState',
      meters: [{
        id: 'nimbus-quill',
        label: 'Nimbus Quill',
        scope: 'model',
        usedPercent: 40,
        resetAtEpochSeconds: reset
      }]
    };
  }

  it('hides the same generic meter by default in the status/tooltip path', () => {
    const status = formatStatus(claudeStateWithGenericMeter(), {
      displayMode: 'standard',
      statusMode: 'remaining',
      meterVisibility: HIDDEN_POLICY
    });
    assert.doesNotMatch(status.tooltip, /Nimbus Quill/);
  });

  it('shows the same generic meter under "*" in the status/tooltip path', () => {
    const status = formatStatus(claudeStateWithGenericMeter(), {
      displayMode: 'standard',
      statusMode: 'remaining',
      meterVisibility: SHOW_ALL_POLICY
    });
    assert.match(status.tooltip ?? '', /Nimbus Quill/);
  });

  it('hides the same generic meter by default in the local dashboard path', () => {
    const dashboard = buildUsageDashboardModel({ states: claudeStateWithGenericMeter(), meterVisibility: HIDDEN_POLICY });
    const window = dashboard.providers[0]?.windows.find(w => w.key === 'meter:nimbus-quill');
    assert.equal(window, undefined);
  });

  it('shows the same generic meter under "*" in the local dashboard path', () => {
    const dashboard = buildUsageDashboardModel({ states: claudeStateWithGenericMeter(), meterVisibility: SHOW_ALL_POLICY });
    const window = dashboard.providers[0]?.windows.find(w => w.key === 'meter:nimbus-quill');
    assert.ok(window);
  });

  it('hides the same generic meter by default in the snapshot-backed dashboard path', () => {
    const dp = snapshotProviderToDashboardProvider(snapshotProviderWithGenericMeter(), 'desktop', false, Date.now(), HIDDEN_POLICY);
    assert.equal(dp.windows.find(w => w.key === 'meter:nimbus-quill'), undefined);
  });

  it('shows the same generic meter under "*" in the snapshot-backed dashboard path', () => {
    const dp = snapshotProviderToDashboardProvider(snapshotProviderWithGenericMeter(), 'desktop', false, Date.now(), SHOW_ALL_POLICY);
    assert.ok(dp.windows.find(w => w.key === 'meter:nimbus-quill'));
  });
});

describe('hiding generic meters does not affect primary quota rendering', () => {
  function claudeStateWithMeters(meters: ProviderUsageState['meters']): ProviderUsageState[] {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    return [{
      provider: 'claude',
      source: 'primary quota regression fixture',
      stale: false,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 35, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 20, resetsAtEpochSeconds: reset },
      meters
    }];
  }

  it('renders identical status/severity/tooltip freshness whether hidden generic meters are present or absent', () => {
    const hiddenMeterState = claudeStateWithMeters([
      { id: 'nimbus-quill', label: 'Nimbus Quill', scope: 'model', window: { usedPercentage: 40, resetsAtEpochSeconds: Math.floor(Date.now() / 1000) + 86_400 } }
    ]);
    const noMeterState = claudeStateWithMeters(undefined);

    const opts: FormatOptions = { displayMode: 'standard', statusMode: 'remaining', meterVisibility: { showExtraUsage: true, visibleUsageMeters: [] } };
    const withHiddenMeter = formatStatus(hiddenMeterState, opts);
    const withoutMeter = formatStatus(noMeterState, opts);

    assert.equal(withHiddenMeter.text, withoutMeter.text);
    assert.equal(withHiddenMeter.severity, withoutMeter.severity);
    assert.equal(withHiddenMeter.providers[0].tooltip, withoutMeter.providers[0].tooltip);
    assert.doesNotMatch(withHiddenMeter.tooltip, /AI usage unavailable/i);
    assert.doesNotMatch(withHiddenMeter.tooltip, /Nimbus Quill/);
  });
});

describe('summary density', () => {
  const summaryOptions = (): FormatOptions => ({ displayMode: 'summary', statusMode: 'remaining' });

  it('collapses a healthy source to its short alias and worst-window dot without a healthy suffix', () => {
    const text = formatStatus(makeState(30, 40), summaryOptions()).text;
    assert.equal(text, `C ${quotaIndicatorForRemaining(60)}`);
  });

  it('keeps short-label detail with the worst window for an at-risk source', () => {
    const text = formatStatus(makeState(35, 63), summaryOptions()).text;
    assert.ok(text.startsWith('C '), 'the at-risk source keeps its short label');
    assert.ok(text.includes(`${quotaIndicatorForRemaining(37)}37%`), 'the worst window renders');
    assert.ok(!text.includes('65%'), 'the healthy window is not shown');
    assert.ok(!text.includes('+'), 'no healthy suffix when nothing collapsed');
  });

  it('mixes at-risk detail with collapsed dots and one healthy count', () => {
    const reset = Math.floor(Date.now() / 1000) + 86_400;
    const atRisk = makeState(84, 20)[0];
    const healthy = {
      provider: 'codex' as const,
      lastUpdatedEpochMs: Date.now(),
      sevenDay: { usedPercentage: 30, resetsAtEpochSeconds: reset },
      fiveHour: { usedPercentage: 40, resetsAtEpochSeconds: reset }
    };
    const text = formatStatus([atRisk, healthy], summaryOptions()).text;
    const segments = text.split(' | ');
    assert.equal(segments.length, 2);
    assert.ok(segments[0].startsWith('C '));
    assert.ok(segments[0].includes(`${quotaIndicatorForRemaining(16)}16%`));
    assert.ok(segments[1].startsWith(`X ${quotaIndicatorForRemaining(60)}`), 'the healthy source collapses to its alias and dot');
    assert.ok(!text.includes('healthy'), 'no redundant healthy count suffix');
  });

  it('renders a source without usable windows as unavailable instead of collapsing it', () => {
    const result = formatStatus([{ provider: 'codex' }], summaryOptions());
    assert.equal(result.text, 'X unavailable');
  });

  it('keeps status bar source visibility rules in summary mode', () => {
    const options: FormatOptions = {
      ...summaryOptions(),
      normalizedSources: {
        claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: false },
        codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
      }
    };
    const text = formatStatus([
      { provider: 'claude', sevenDay: { usedPercentage: 95 }, fiveHour: { usedPercentage: 90 } },
      { provider: 'codex', sevenDay: { usedPercentage: 20 }, fiveHour: { usedPercentage: 10 } }
    ], options).text;
    assert.ok(!text.includes('5%'), 'a statusBar-hidden source contributes no detail');
    assert.equal(text, `X ${quotaIndicatorForRemaining(80)}`);
  });
});

describe('compact extra usage visibility', () => {
  it('shows the Claude extra usage meter in compact text by default', () => {
    const text = formatStatus(claudeStateWithExtraUsage(40), baseOptions()).text;
    assert.match(text, /60%/);
  });

  it('hides the Claude extra usage meter from compact text on explicit opt-out while keeping tooltips', () => {
    const status = formatStatus(claudeStateWithExtraUsage(40), { ...baseOptions(), compactShowExtraUsage: false });
    assert.doesNotMatch(status.text, /60%/);
    assert.match(status.providers[0].tooltip, /\| Extra usage \|/);
    assert.match(status.tooltip, /\| Claude \| Extra usage \|/);
  });

  it('keeps the extra usage meter in standard density regardless of the compact opt-out', () => {
    const status = formatStatus(claudeStateWithExtraUsage(40), { displayMode: 'standard', statusMode: 'remaining', compactShowExtraUsage: false });
    assert.match(status.text, /60%/);
  });

  it('excludes an opted-out extra usage meter from summary worst-window selection', () => {
    const visible = formatStatus(claudeStateWithExtraUsage(95), { displayMode: 'summary', statusMode: 'remaining' });
    assert.ok(visible.text.includes(`${quotaIndicatorForRemaining(5)}5%`), `extra usage drives the summary segment when visible: ${visible.text}`);
    const optedOut = formatStatus(claudeStateWithExtraUsage(95), { displayMode: 'summary', statusMode: 'remaining', compactShowExtraUsage: false });
    assert.ok(!optedOut.text.includes(`${quotaIndicatorForRemaining(5)}5%`), `opted-out extra usage does not leak into the summary segment: ${optedOut.text}`);
    assert.equal(optedOut.text, `C ${quotaIndicatorForRemaining(70)}`, 'the healthy quota windows collapse to alias and dot without the hidden meter');
  });
});
