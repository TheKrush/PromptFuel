import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { resolveCodexSessionsPath } from './codexHome';
import { resolveClaudeProjectsPath } from './claudeHome';
import { DisplayMode, ProviderName, SourceConfigEntry } from './types';
import {
  expandHome,
  normalizeConfiguredSnapshotPath,
  resolveConfiguredSourcesFromInspection,
  resolveMachineScopedSettingFromInspection,
  resolveSourcesFromRaw,
  getEnabledProvidersFromSources,
  getSnapshotSourcesFromSources,
  normalizeStatusBarDensity,
  normalizeStatusBarClickAction,
  type StatusBarClickAction
} from './configSources';
import { logPromptFuel } from './logger';
import {
  MeterVisibilityPolicy,
  normalizeVisibleUsageMeters,
  normalizeShowExtraUsage
} from './display/meterVisibility';
import { resolveMachineFolds, type MachineFoldMap } from './snapshot/machineFold';

export interface PromptFuelConfig {
  enabledProviders: ProviderName[];
  normalizedSources: Record<string, SourceConfigEntry>;
  /** True when the user set `promptFuel.sources`; only the sources listed there may be shown. */
  sourcesConfigured: boolean;
  refreshIntervalMinutes: number;
  stateDirectory: string;
  claudeProjectsPath: string;
  authenticatedQuota: AuthenticatedQuotaConfig;
  codexSessionsPath: string;
  displayMode: DisplayMode;
  /** What the status bar item opens when clicked. */
  statusBarClickAction: StatusBarClickAction;
  /** Shows the OpenAI credit suffix in the compact and summary status bar tiers when true (default). */
  statusBarCompactShowCredits: boolean;
  /** Shows the Claude extra usage meter in the compact and summary status bar tiers when true (default). */
  statusBarCompactShowExtraUsage: boolean;
  /** Shows the local/imported tag next to each Fuel sidebar source when true (default). */
  sidebarShowSourceTags: boolean;
  /** `promptFuel.opencode.enabled` (default false): opt-in OpenCode consumption telemetry dashboard tab. */
  opencodeTelemetryEnabled: boolean;
  statusMode: 'remaining' | 'used';
  freshResetToleranceSeconds: number;
  snapshot: SnapshotConfig;
  weekStartsOn: number;  // 0=Sun..6=Sat, display ordering only
  meterVisibility: MeterVisibilityPolicy;
}

export interface AuthenticatedQuotaConfig {
  providers: ProviderName[];
  refreshIntervalMinutes: number;
}

export interface SnapshotConfig {
  enabled: boolean;
  machineLabel: string;
  path: string;
  remoteSources: string[];
  statusBarSources: string[];
  remoteMachineLabels: Record<string, string>;
  /** Validated `source label -> destination label` folds; empty when unset or invalid. */
  foldedMachines: MachineFoldMap;
  /** Human-readable reasons for any ignored `foldedMachines` entries. */
  foldedMachineWarnings: string[];
}

const DEFAULT_FRESH_RESET_TOLERANCE_SECONDS = 120;
const DEFAULT_STATUS_MODE: 'remaining' = 'remaining';

let internalStateDirectoryOverride: string | undefined;
const loggedWorkspaceSnapshotIgnoreKeys = new Set<string>();

function readMachineSnapshotSetting<T>(
  cfg: vscode.WorkspaceConfiguration,
  key: 'snapshot.enabled' | 'snapshot.machineLabel' | 'snapshot.path',
  fallback: T
): T {
  const resolved = resolveMachineScopedSettingFromInspection(
    cfg.inspect<T>(key),
    fallback
  );
  if (resolved.workspaceIgnored && !loggedWorkspaceSnapshotIgnoreKeys.has(key)) {
    loggedWorkspaceSnapshotIgnoreKeys.add(key);
    logPromptFuel(`Workspace setting for promptFuel.${key} was ignored; configure snapshot settings in user/machine settings.`);
  }
  return resolved.value;
}

export function setInternalStateDirectory(dirPath: string): void {
  internalStateDirectoryOverride = dirPath;
}

export function getConfig(): PromptFuelConfig {
  const cfg = vscode.workspace.getConfiguration('promptFuel');
  const rawSnapshotEnabled = readMachineSnapshotSetting<unknown>(cfg, 'snapshot.enabled', false);
  const snapshotEnabled = typeof rawSnapshotEnabled === 'boolean' ? rawSnapshotEnabled : false;
  const rawSnapshotPath = readMachineSnapshotSetting<unknown>(cfg, 'snapshot.path', '');
  const configuredSnapshotPath = typeof rawSnapshotPath === 'string' ? rawSnapshotPath : '';
  const displayMode = normalizeStatusBarDensity(cfg.get<unknown>('statusBarDensity'));
  // Defaults true: users see credit balances and Claude extra usage in the compact tiers without editing settings.
  // Explicit user overrides (false) are preserved; only unset settings fall back to the default.
  const statusBarCompactShowCredits = cfg.get<boolean>('statusBarCompactShowCredits') ?? true;
  const statusBarCompactShowExtraUsage = cfg.get<boolean>('statusBarCompactShowExtraUsage') ?? true;
  const sidebarShowSourceTags = cfg.get<boolean>('sidebarShowSourceTags') ?? true;
  // Opt-in by default-off: no OpenCode database access happens until the user enables the tab.
  const opencodeTelemetryEnabled = cfg.get<boolean>('opencode.enabled') ?? false;
  const statusBarClickAction = normalizeStatusBarClickAction(cfg.get<unknown>('statusBarClickAction'));

  const rawSources = resolveConfiguredSourcesFromInspection(
    cfg.inspect<Record<string, Partial<SourceConfigEntry>>>('sources')
  );
  const normalizedSources = resolveSourcesFromRaw(rawSources);
  const enabledProviders = getEnabledProvidersFromSources(normalizedSources);
  const snapshotSources = getSnapshotSourcesFromSources(normalizedSources);
  const refreshIntervalMinutes = Math.max(1, cfg.get<number>('refreshIntervalMinutes') ?? 5);
  const authenticatedProviders = enabledProviders;
  const rawMachineLabel = readMachineSnapshotSetting<unknown>(cfg, 'snapshot.machineLabel', '');
  const machineLabel = typeof rawMachineLabel === 'string' ? rawMachineLabel : '';
  const machineFolds = resolveMachineFolds(
    resolveMachineScopedSettingFromInspection(cfg.inspect<unknown>('snapshot.foldedMachines'), {}).value,
    machineLabel
  );

  return {
    enabledProviders,
    normalizedSources,
    sourcesConfigured: rawSources !== undefined,
    refreshIntervalMinutes,
    stateDirectory: internalStateDirectoryOverride || defaultStateDirectory(),
    claudeProjectsPath: resolveClaudeProjectsPath(),
    authenticatedQuota: {
      providers: authenticatedProviders,
      refreshIntervalMinutes
    },
    codexSessionsPath: resolveCodexSessionsPath(),
    displayMode,
    statusBarClickAction,
    statusBarCompactShowCredits,
    statusBarCompactShowExtraUsage,
    sidebarShowSourceTags,
    opencodeTelemetryEnabled,
    statusMode: DEFAULT_STATUS_MODE,
    freshResetToleranceSeconds: DEFAULT_FRESH_RESET_TOLERANCE_SECONDS,
    snapshot: {
      enabled: snapshotEnabled,
      machineLabel,
      path: normalizeConfiguredSnapshotPath(configuredSnapshotPath),
      remoteSources: snapshotSources.remoteSources,
      statusBarSources: snapshotSources.statusBarSources,
      remoteMachineLabels: snapshotSources.remoteMachineLabels,
      foldedMachines: machineFolds.folds,
      foldedMachineWarnings: machineFolds.warnings
    },
    weekStartsOn: weekStartsOnToIndex(cfg.get<string>('weekStartsOn') ?? 'sunday'),
    meterVisibility: {
      showExtraUsage: normalizeShowExtraUsage(cfg.get<unknown>('showExtraUsage')),
      visibleUsageMeters: normalizeVisibleUsageMeters(cfg.get<unknown>('visibleUsageMeters'))
    }
  };
}

function weekStartsOnToIndex(value: string): number {
  if (value === 'monday') { return 1; }
  if (value === 'saturday') { return 6; }
  return 0;  // default: sunday
}

export function defaultStateDirectory(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'PromptFuel');
  }
  return path.join(os.homedir(), '.prompt-fuel');
}

export { expandHome };
