import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  normalizeConfiguredSnapshotPath,
  resolveConfiguredSourcesFromInspection,
  resolveMachineScopedSettingFromInspection,
  resolveSourcesFromRaw,
  getEnabledProvidersFromSources,
  getSnapshotSourcesFromSources,
  normalizeStatusBarDensity,
  normalizeStatusBarClickAction
} from '../configSources';
import type { SourceConfigEntry } from '../types';

describe('source config normalization', () => {
  it('returns known provider defaults when no sources configured', () => {
    const result = resolveSourcesFromRaw(undefined);
    assert.equal(Object.keys(result).length, 4);
    assert.ok(result.claude);
    assert.ok(result.codex);
    assert.equal(result.claude.enabled, true);
    assert.equal(result.claude.label, 'Claude');
    assert.equal(result.claude.shortLabel, 'C');
    assert.equal(result.claude.statusBar, true);
    assert.equal(result.codex.label, 'Codex');
    assert.equal(result.codex.shortLabel, 'X');
    assert.equal(result['antigravity-gemini'].enabled, false);
    assert.equal(result['antigravity-claude-gpt'].enabled, false);
  });

  it('returns known provider defaults when empty sources configured', () => {
    const result = resolveSourcesFromRaw({});
    assert.equal(Object.keys(result).length, 4);
    assert.equal(result.claude.label, 'Claude');
    assert.equal(result.codex.label, 'Codex');
    assert.equal(result['antigravity-gemini'].enabled, false);
    assert.equal(result['antigravity-claude-gpt'].enabled, false);
  });

  it('absorbs custom source configuration', () => {
    const raw = {
      claude: { enabled: true, label: 'My Claude', shortLabel: 'MC', statusBar: false },
      codex: { enabled: false }
    };
    const result = resolveSourcesFromRaw(raw);
    assert.equal(result.claude.label, 'My Claude');
    assert.equal(result.claude.shortLabel, 'MC');
    assert.equal(result.claude.statusBar, false);
    assert.equal(result.codex.enabled, false);
    assert.equal(result.codex.label, 'Codex'); // default fallback
    assert.equal(result.codex.shortLabel, 'X'); // default fallback
  });

  it('does not synthesize omitted known providers for explicit sources', () => {
    const result = resolveSourcesFromRaw({
      codex: { enabled: true }
    });
    assert.deepEqual(Object.keys(result), ['codex']);
    assert.equal(result.codex.label, 'Codex');
    assert.equal(result.codex.shortLabel, 'X');
    assert.equal(result.claude, undefined);
  });

  it('keeps explicit local and snapshot sources without adding omitted locals', () => {
    const result = resolveSourcesFromRaw({
      codex: { enabled: true },
      'PHOENIX/claude': { enabled: true, label: 'ClaudeP', shortLabel: 'CP', statusBar: true }
    });
    assert.deepEqual(Object.keys(result), ['codex', 'PHOENIX/claude']);
    assert.equal(result.codex.label, 'Codex');
    assert.equal(result['PHOENIX/claude'].shortLabel, 'CP');
    assert.equal(result.claude, undefined);
  });

  it('adds snapshot sources alongside known providers', () => {
    const raw = {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true },
      'WATCHER/codex': { enabled: true, label: 'Codex · WATCHER', shortLabel: 'XW', statusBar: true }
    };
    const result = resolveSourcesFromRaw(raw);
    assert.equal(Object.keys(result).length, 3);
    assert.equal(result['WATCHER/codex'].label, 'Codex · WATCHER');
    assert.equal(result['WATCHER/codex'].shortLabel, 'XW');
    assert.equal(result['WATCHER/codex'].statusBar, true);
  });

  it('applies partial overrides with defaults for missing fields', () => {
    const raw = {
      claude: { enabled: true, label: '' } as Partial<SourceConfigEntry>,
      codex: { enabled: false }
    };
    const result = resolveSourcesFromRaw(raw);
    assert.equal(result.claude.enabled, true);
    assert.equal(result.claude.label, 'Claude'); // default
    assert.equal(result.claude.shortLabel, 'C'); // default
  });
});

describe('source config inspection', () => {
  it('ignores extension defaults when explicit sources are configured', () => {
    const result = resolveConfiguredSourcesFromInspection({
      defaultValue: {
        claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
        codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
      },
      workspaceValue: {
        codex: { enabled: true }
      }
    });
    assert.deepEqual(result, {
      codex: { enabled: true }
    });
  });

  it('returns undefined when no explicit sources are configured', () => {
    const result = resolveConfiguredSourcesFromInspection({
      defaultValue: {
        claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
        codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
      }
    });
    assert.equal(result, undefined);
  });
});

describe('getEnabledProvidersFromSources', () => {
  it('returns only enabled local providers', () => {
    const sources: Record<string, SourceConfigEntry> = {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: false, label: 'Codex', shortLabel: 'X', statusBar: true },
      'WATCHER/codex': { enabled: true, label: 'Codex · W', shortLabel: 'XW', statusBar: true }
    };
    const result = getEnabledProvidersFromSources(sources);
    assert.deepEqual(result, ['claude']);
  });

  it('returns all enabled local providers', () => {
    const sources: Record<string, SourceConfigEntry> = {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
    };
    const result = getEnabledProvidersFromSources(sources);
    assert.deepEqual(result, ['claude', 'codex']);
  });

  it('returns empty when all local providers disabled', () => {
    const sources: Record<string, SourceConfigEntry> = {
      claude: { enabled: false, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: false, label: 'Codex', shortLabel: 'X', statusBar: true }
    };
    const result = getEnabledProvidersFromSources(sources);
    assert.deepEqual(result, []);
  });

  it('returns only explicitly configured enabled local providers', () => {
    const sources = resolveSourcesFromRaw({
      codex: { enabled: true },
      'PHOENIX/claude': { enabled: true, label: 'ClaudeP', shortLabel: 'CP', statusBar: true }
    });
    const result = getEnabledProvidersFromSources(sources);
    assert.deepEqual(result, ['codex']);
  });

  it('does not return imported snapshot sources as local providers', () => {
    const sources = resolveSourcesFromRaw({
      'PHOENIX/claude': { enabled: true, label: 'ClaudeP', shortLabel: 'CP', statusBar: true },
      'PHOENIX/codex': { enabled: true, label: 'CodexP', shortLabel: 'XP', statusBar: true }
    });
    const result = getEnabledProvidersFromSources(sources);
    assert.deepEqual(result, []);
  });
});

describe('getSnapshotSourcesFromSources', () => {
  it('returns empty when no snapshot sources', () => {
    const sources: Record<string, SourceConfigEntry> = {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true }
    };
    const result = getSnapshotSourcesFromSources(sources);
    assert.deepEqual(result.remoteSources, []);
    assert.deepEqual(result.statusBarSources, []);
    assert.deepEqual(result.remoteMachineLabels, {});
  });

  it('categorizes snapshot sources by enabled and statusBar', () => {
    const sources: Record<string, SourceConfigEntry> = {
      claude: { enabled: true, label: 'Claude', shortLabel: 'C', statusBar: true },
      codex: { enabled: true, label: 'Codex', shortLabel: 'X', statusBar: true },
      'WATCHER/codex': { enabled: true, label: 'Codex · W', shortLabel: 'XW', statusBar: true },
      'WATCHER/claude': { enabled: true, label: 'Claude · W', shortLabel: 'CW', statusBar: false },
      'DISABLED/codex': { enabled: false, label: 'Disabled', shortLabel: 'D', statusBar: true }
    };
    const result = getSnapshotSourcesFromSources(sources);
    assert.deepEqual(result.remoteSources, ['WATCHER/codex', 'WATCHER/claude']);
    assert.deepEqual(result.statusBarSources, ['WATCHER/codex']);
    assert.deepEqual(result.remoteMachineLabels, {
      WATCHER: 'WATCHER'
    });
  });
});

describe('status bar density config', () => {
  it('maps public density values to display modes', () => {
    assert.equal(normalizeStatusBarDensity('standard'), 'standard');
    assert.equal(normalizeStatusBarDensity('compact'), 'compact');
    assert.equal(normalizeStatusBarDensity('summary'), 'summary');
    assert.equal(normalizeStatusBarDensity('countdown'), 'standard');
    assert.equal(normalizeStatusBarDensity(undefined), 'standard');
  });
});

describe('source sidebar visibility resolution', () => {
  it('defaults the sidebar field to true and preserves an explicit false', () => {
    const defaults = resolveSourcesFromRaw(undefined);
    assert.equal(defaults.claude.sidebar, true);
    const configured = resolveSourcesFromRaw({ claude: { enabled: true, sidebar: false } });
    assert.equal(configured.claude.sidebar, false, 'an explicit sidebar opt-out is preserved');
    assert.equal(configured.claude.statusBar, true, 'sidebar visibility is independent of status bar visibility');
    const remoteEntry = resolveSourcesFromRaw({ 'WATCHER/codex': { enabled: true, label: 'Codex Work' } });
    assert.equal(remoteEntry['WATCHER/codex'].sidebar, true, 'unset sidebar visibility defaults to shown');
  });
});

describe('status bar click action config', () => {
  it('maps public click actions conservatively', () => {
    assert.equal(normalizeStatusBarClickAction('dashboard'), 'dashboard');
    assert.equal(normalizeStatusBarClickAction('overview'), 'overview');
    assert.equal(normalizeStatusBarClickAction('menu'), 'dashboard');
    assert.equal(normalizeStatusBarClickAction(undefined), 'dashboard');
  });
});

describe('snapshot user/machine consent and path boundaries', () => {
  it('declares machine scope on snapshot publication, identity, and path settings in package.json', () => {
    const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const props = pkg.contributes?.configuration?.properties ?? {};
    assert.equal(props['promptFuel.snapshot.enabled']?.scope, 'machine');
    assert.equal(props['promptFuel.snapshot.machineLabel']?.scope, 'machine');
    assert.equal(props['promptFuel.snapshot.path']?.scope, 'machine');
    assert.equal(props['promptFuel.snapshot.foldedMachines']?.scope, 'application');
  });

  it('ignores workspace and workspace-folder overrides for machine-scoped snapshot settings', () => {
    const enabledFromWorkspaceOnly = resolveMachineScopedSettingFromInspection(
      { defaultValue: false, workspaceValue: true, workspaceFolderValue: true },
      false
    );
    assert.deepEqual(enabledFromWorkspaceOnly, { value: false, workspaceIgnored: true });

    const userWinsOverWorkspace = resolveMachineScopedSettingFromInspection(
      { defaultValue: '', globalValue: '/user/snapshots', workspaceValue: '/workspace/redirect' },
      ''
    );
    assert.deepEqual(userWinsOverWorkspace, { value: '/user/snapshots', workspaceIgnored: true });

    const uninspectedStubFallback = resolveMachineScopedSettingFromInspection(undefined, '');
    assert.deepEqual(uninspectedStubFallback, { value: '', workspaceIgnored: false });
  });

  it('enforces user/machine authority in getConfig when workspace overrides snapshot settings', () => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const safeUserDir = path.join(os.tmpdir(), 'promptfuel-user-snapshots');
    const workspaceRedirectDir = path.join(os.tmpdir(), 'promptfuel-workspace-redirect');
    const vscodeStub = {
      window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) },
      workspace: {
        getConfiguration: () => ({
          get: (key: string) => {
            if (key === 'snapshot.enabled') return true;
            if (key === 'snapshot.machineLabel') return 'workspace-spoof';
            if (key === 'snapshot.path') return workspaceRedirectDir;
            return undefined;
          },
          inspect: (key: string) => {
            if (key === 'snapshot.enabled') return { defaultValue: false, workspaceValue: true };
            if (key === 'snapshot.machineLabel') return { defaultValue: '', globalValue: 'desktop', workspaceValue: 'workspace-spoof' };
            if (key === 'snapshot.path') return { defaultValue: '', globalValue: safeUserDir, workspaceFolderValue: workspaceRedirectDir };
            return {};
          }
        })
      }
    };
    try {
      Module._load = function (request: string, ...args: unknown[]) {
        return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...args);
      };
      delete require.cache[require.resolve('../config')];
      delete require.cache[require.resolve('../logger')];
      const freshConfig = require('../config') as typeof import('../config');
      const cfg = freshConfig.getConfig();
      assert.equal(cfg.snapshot.enabled, false, 'workspace cannot enable snapshot writing');
      assert.equal(cfg.snapshot.machineLabel, 'desktop', 'workspace cannot override user machineLabel');
      assert.equal(cfg.snapshot.path, path.resolve(safeUserDir), 'workspace cannot redirect snapshot destination');
    } finally {
      delete require.cache[require.resolve('../config')];
      delete require.cache[require.resolve('../logger')];
      Module._load = originalLoad;
    }
  });

  it('accepts safe absolute or ~/ subfolder snapshot paths and rejects relative, traversal, root, or bare home paths', () => {
    const safeSubdir = path.join(os.tmpdir(), 'promptfuel-safe-subdir');
    assert.equal(normalizeConfiguredSnapshotPath(safeSubdir), path.resolve(safeSubdir));
    assert.equal(normalizeConfiguredSnapshotPath('~/PromptFuelSnapshots'), path.join(os.homedir(), 'PromptFuelSnapshots'));
    if (process.platform === 'win32') {
      assert.equal(normalizeConfiguredSnapshotPath('C:\\data\\snapshots'), 'C:\\data\\snapshots');
      assert.equal(normalizeConfiguredSnapshotPath('\\\\server\\share\\snapshots'), '\\\\server\\share\\snapshots');
      assert.equal(normalizeConfiguredSnapshotPath('\\snapshots'), '');
      assert.equal(normalizeConfiguredSnapshotPath('\\\\server\\share'), '');
    }
    assert.equal(normalizeConfiguredSnapshotPath(''), '');
    assert.equal(normalizeConfiguredSnapshotPath('   '), '');
    assert.equal(normalizeConfiguredSnapshotPath('relative/snapshots'), '');
    assert.equal(normalizeConfiguredSnapshotPath('./snapshots'), '');
    assert.equal(normalizeConfiguredSnapshotPath('~/../escape'), '');
    assert.equal(normalizeConfiguredSnapshotPath(path.join(os.tmpdir(), 'a') + path.sep + '..' + path.sep + 'b'), '');
    assert.equal(normalizeConfiguredSnapshotPath('~'), '');
    assert.equal(normalizeConfiguredSnapshotPath(os.homedir()), '');
    assert.equal(normalizeConfiguredSnapshotPath(os.tmpdir()), '');
    assert.equal(normalizeConfiguredSnapshotPath(path.parse(safeSubdir).root), '');
    assert.equal(normalizeConfiguredSnapshotPath(`${safeSubdir}\u0000evil`), '');
  });
});
