import * as vscode from 'vscode';

import { getConfig } from '../config';
import {
  generateAgentInstructions,
  normalizeAgentInstructionsOptions,
  validateCompactDir,
  validateThresholds,
  MAX_CUSTOM_LENGTH,
  type AgentInstructionsOptions
} from '../agentInstructions/generate';
import { listCompactMachines, resolveCompactDir, type CompactMachine } from '../agentInstructions/machines';

const STATE_KEY = 'promptFuel.agentInstructions';

interface SavedSelection {
  options: AgentInstructionsOptions;
  /** Selected compact file name; empty means "several machines". Undefined means this machine. */
  machine?: string;
}

export interface AgentPageModel {
  enabled: boolean;
  compactDir: string;
  machines: CompactMachine[];
  machine: string;
  options: AgentInstructionsOptions;
  error: string;
  preview: string;
}

function readSaved(context: vscode.ExtensionContext): SavedSelection {
  const raw = context.globalState.get<{ machine?: unknown }>(STATE_KEY);
  return {
    options: normalizeAgentInstructionsOptions(context.globalState.get(STATE_KEY)),
    machine: typeof raw?.machine === 'string' ? raw.machine : undefined
  };
}

/**
 * Builds the page model. `draft` is the unsaved webview input; only a draft with valid thresholds is
 * persisted, and the preview is empty while it is invalid or snapshot writing is off.
 */
export async function buildAgentPageModel(context: vscode.ExtensionContext, draft?: unknown): Promise<AgentPageModel> {
  const cfg = getConfig();
  const compactDir = resolveCompactDir(cfg.snapshot.path, cfg.stateDirectory);
  const listedMachines = cfg.sourcesConfigured ? Object.keys(cfg.snapshot.remoteMachineLabels) : undefined;
  const machines = await listCompactMachines(compactDir, cfg.snapshot.machineLabel, undefined, listedMachines);
  const saved = readSaved(context);

  let options = saved.options;
  let machine = saved.machine;
  let error = '';
  if (draft && typeof draft === 'object') {
    const raw = draft as Record<string, unknown>;
    const thresholds = (raw.thresholds ?? {}) as Record<string, unknown>;
    const numbers = {
      conserve: Number(thresholds.conserve),
      checkpoint: Number(thresholds.checkpoint),
      stop: Number(thresholds.stop)
    };
    error = validateThresholds(numbers) ?? '';
    options = {
      ...normalizeAgentInstructionsOptions({ ...raw, thresholds: error ? saved.options.thresholds : numbers }),
      custom: typeof raw.custom === 'string' ? raw.custom.slice(0, MAX_CUSTOM_LENGTH) : ''
    };
    if (typeof raw.machine === 'string') machine = raw.machine;
    if (!error) await context.globalState.update(STATE_KEY, { ...options, machine });
  }

  const self = machines.find(item => item.isSelf);
  const selected = machine === '' ? undefined : machines.find(item => item.fileName === machine) ?? self;
  const enabled = cfg.snapshot.enabled;
  error = validateCompactDir(compactDir)
    ?? (cfg.snapshot.path && !cfg.snapshot.machineLabel
      ? 'Set promptFuel.snapshot.machineLabel: without it this machine writes no compact file to the shared folder.'
      : error);
  const preview = enabled && !error
    ? generateAgentInstructions({
      ...options,
      compactDir,
      refreshIntervalSeconds: cfg.refreshIntervalMinutes * 60,
      ...(selected ? { machine: { fileName: selected.fileName, label: selected.label } } : {})
    })
    : '';

  return { enabled, compactDir, machines, machine: selected?.fileName ?? '', options, error, preview };
}
