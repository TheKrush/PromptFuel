import * as os from 'node:os';
import * as path from 'node:path';
import { DisplayMode, KNOWN_PROVIDERS, LOCAL_PROVIDER_IDS, ProviderName, SourceConfigEntry } from './types';

export interface SettingValueInspection<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

/**
 * Resolves a user/machine-only setting from a VS Code configuration inspection, ignoring any
 * workspace or workspace-folder override so untrusted or shared workspaces cannot enable export,
 * change machine identity, or redirect snapshot filesystem operations.
 */
export function resolveMachineScopedSettingFromInspection<T>(
  inspection: SettingValueInspection<T> | undefined,
  fallback: T
): { value: T; workspaceIgnored: boolean } {
  if (!inspection) {
    return {
      value: fallback,
      workspaceIgnored: false
    };
  }
  const workspaceIgnored = inspection.workspaceValue !== undefined || inspection.workspaceFolderValue !== undefined;
  const value = inspection.globalValue !== undefined
    ? inspection.globalValue
    : inspection.defaultValue !== undefined
      ? inspection.defaultValue
      : fallback;
  return { value, workspaceIgnored };
}

export function expandHome(value: string): string {
  if (!value) {
    return value;
  }
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function normalizePathForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Validates and resolves a configured snapshot directory path. Rejects empty/whitespace strings,
 * control characters, `..` traversal segments, relative paths (other than `~/...`), filesystem or
 * UNC share roots, and the bare user home or system temp root directory.
 */
export function normalizeConfiguredSnapshotPath(rawValue: unknown): string {
  if (typeof rawValue !== 'string') {
    return '';
  }
  const trimmed = rawValue.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) {
    return '';
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..') || trimmed === '~') {
    return '';
  }
  const expanded = expandHome(trimmed);
  // A single leading slash on Windows depends on the process's current drive.
  if (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/? .][^\\/]*[\\/][^\\/]+)/i.test(expanded)) {
    return '';
  }
  if (!path.isAbsolute(expanded)) {
    return '';
  }
  const resolved = path.resolve(expanded);
  const parsed = path.parse(resolved);
  if (parsed.base === '' || resolved === parsed.root) {
    return '';
  }
  const comparable = normalizePathForComparison(resolved);
  if (
    comparable === normalizePathForComparison(os.homedir()) ||
    comparable === normalizePathForComparison(os.tmpdir())
  ) {
    return '';
  }
  return resolved;
}

export interface SourceConfigInspection {
  defaultValue?: Record<string, Partial<SourceConfigEntry>>;
  globalValue?: Record<string, Partial<SourceConfigEntry>>;
  workspaceValue?: Record<string, Partial<SourceConfigEntry>>;
  workspaceFolderValue?: Record<string, Partial<SourceConfigEntry>>;
}

export function resolveConfiguredSourcesFromInspection(
  inspection: SourceConfigInspection | undefined
): Record<string, Partial<SourceConfigEntry>> | undefined {
  if (!inspection) {
    return undefined;
  }

  const configured: Record<string, Partial<SourceConfigEntry>> = {};
  let hasConfiguredSources = false;

  for (const value of [inspection.globalValue, inspection.workspaceValue, inspection.workspaceFolderValue]) {
    if (!value || typeof value !== 'object' || Object.keys(value).length === 0) {
      continue;
    }
    Object.assign(configured, value);
    hasConfiguredSources = true;
  }

  return hasConfiguredSources ? configured : undefined;
}

export function resolveSourcesFromRaw(raw: Record<string, Partial<SourceConfigEntry>> | undefined): Record<string, SourceConfigEntry> {
  const result: Record<string, SourceConfigEntry> = {};

  if (raw && typeof raw === 'object' && Object.keys(raw).length > 0) {
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      const defaults = KNOWN_PROVIDERS[id];
      result[id] = {
        enabled: entry.enabled ?? defaults?.enabled ?? true,
        label: entry.label || defaults?.label || id,
        shortLabel: entry.shortLabel || defaults?.shortLabel || id.charAt(0).toUpperCase(),
        statusBar: entry.statusBar ?? defaults?.statusBar ?? true,
        sidebar: entry.sidebar ?? defaults?.sidebar ?? true
      };
    }
  } else {
    for (const [id, defaults] of Object.entries(KNOWN_PROVIDERS)) {
      result[id] = { ...defaults };
    }
  }

  return result;
}

export function getEnabledProvidersFromSources(sources: Record<string, SourceConfigEntry>): ProviderName[] {
  return Object.entries(sources)
    .filter(([id, s]) => LOCAL_PROVIDER_IDS.has(id) && s.enabled)
    .map(([id]) => id as ProviderName);
}

export function getSnapshotSourcesFromSources(sources: Record<string, SourceConfigEntry>): {
  remoteSources: string[];
  statusBarSources: string[];
  remoteMachineLabels: Record<string, string>;
} {
  const remoteSources: string[] = [];
  const statusBarSources: string[] = [];
  const remoteMachineLabels: Record<string, string> = {};

  for (const [id, entry] of Object.entries(sources)) {
    if (LOCAL_PROVIDER_IDS.has(id)) continue;
    if (!entry.enabled) continue;
    remoteSources.push(id);
    if (entry.statusBar) {
      statusBarSources.push(id);
    }
    const slashIdx = id.indexOf('/');
    if (slashIdx > 0 && slashIdx < id.length - 1) {
      const machineLabel = id.slice(0, slashIdx);
      remoteMachineLabels[machineLabel] = machineLabel;
    }
  }

  return { remoteSources, statusBarSources, remoteMachineLabels };
}

export function normalizeStatusBarDensity(value: unknown): DisplayMode {
  if (value === 'summary') {
    return 'summary';
  }
  return value === 'compact' ? 'compact' : 'standard';
}

/** What the status bar item opens when clicked: the dashboard (established behavior) or the usage overview. */
export type StatusBarClickAction = 'dashboard' | 'overview';

export function normalizeStatusBarClickAction(value: unknown): StatusBarClickAction {
  return value === 'overview' ? 'overview' : 'dashboard';
}
