import { randomBytes } from 'node:crypto';
import { EXTENSION_VERSION } from '../version';

export function buildPromptFuelPanelHtml(cssUri: string, scriptUri: string, cspSource: string): string {
  const nonce = randomBytes(16).toString('base64url');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' ${cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${cssUri}">
</head>
<body>
<h1 class="app-title">PromptFuel</h1>
<p class="sub">Usage dashboard and quota monitor. v${EXTENSION_VERSION}</p>

<div class="tabs" role="tablist" aria-label="PromptFuel sections">
  <button class="tab active" data-tab="usage" data-provider-tab="overview" role="tab" aria-selected="true">Overview</button>
  <button class="tab" data-tab="usage" data-provider-tab="claude" role="tab" aria-selected="false">Claude</button>
  <button class="tab" data-tab="usage" data-provider-tab="codex" role="tab" aria-selected="false">Codex</button>
  <button class="tab" data-tab="usage" data-provider-tab="antigravity" role="tab" aria-selected="false">Antigravity</button>
  <button class="tab" data-tab="usage" data-provider-tab="openai" role="tab" aria-selected="false">OpenAI Analytics</button>
  <button class="tab" data-tab="usage" data-provider-tab="opencode" role="tab" aria-selected="false">OpenCode</button>
  <button class="tab" data-tab="usage" data-provider-tab="refills" role="tab" aria-selected="false">Refills</button>
  <button class="tab" data-tab="usage" data-provider-tab="bonusFuel" role="tab" aria-selected="false">Bonus Fuel</button>
</div>

<section id="tab-usage" class="tab-panel active" role="tabpanel">
  <div class="usage-dashboard">
    <div class="usage-header">
      <div>
        <h2>Usage</h2>
        <p class="muted">Quota windows, today usage, history, and model distribution per provider.</p>
      </div>
      <div class="usage-header-actions">
        <button class="btn-secondary" id="settingsBtn" type="button">Settings</button>
        <button class="btn-secondary" id="agentInstructionsBtn" type="button">Agent Instructions</button>
        <button class="btn-primary" id="refreshUsageBtn" type="button">Refresh Usage</button>
      </div>
    </div>

    <div id="usageExtraTab" hidden></div>

    <div id="usageSourceModeControls" class="usage-source-mode-controls" aria-live="polite"></div>

    <div id="usageRefillRail" class="usage-refill-rail" hidden></div>

    <section class="usage-dashboard-section" id="usageGlanceSection" aria-label="At a glance">
      <div class="usage-section-head">
        <div id="usageAtAGlanceTitle">
          <h3 class="usage-section-title"><span>At a glance</span></h3>
        </div>
        <p id="usageAtAGlanceCopy" class="usage-section-copy">Current quota window state per provider.</p>
      </div>
      <div id="usageDashboardCards" class="usage-provider-grid">
        <div class="usage-empty">Opening this panel refreshes usage automatically.</div>
      </div>
    </section>

    <div id="usageDetails" class="usage-details">
      <div class="usage-empty">Loading usage details...</div>
    </div>

    <div id="usageRefreshStatus" class="usage-status">Waiting for usage refresh...</div>

    <div id="usageHistoryProgressNote" class="usage-history-progress-note" aria-live="polite" hidden></div>
  </div>
</section>

<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
