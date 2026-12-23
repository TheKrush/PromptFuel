import * as vscode from 'vscode';

import { claudeHomeFingerprint } from '../claudeHome';
import { codexHomeFingerprint } from '../codexHome';
import { getConfig } from '../config';
import { logPromptFuel } from '../logger';
import type { ProviderUsageState } from '../types';
import type { RefillEvent, RefillProvider } from './detector';
import { liveReadings, observeLiveQuota, readLedger } from './ledger';
import { claimAlert, refillMessage, shouldNotify, type RefillAlertPrefs } from './notify';

const MUTE_KEY = 'promptFuel.refills.mutedInWindow';

export interface RefillContext {
  events: RefillEvent[];
  prefs: { fiveHour: boolean; sevenDay: boolean; mutedInWindow: boolean };
}

let extensionContext: vscode.ExtensionContext | undefined;
let events: RefillEvent[] = [];

function readPrefs(): RefillAlertPrefs {
  const cfg = vscode.workspace.getConfiguration('promptFuel');
  return {
    fiveHour: cfg.get<boolean>('refills.notifyFiveHour') === true,
    sevenDay: cfg.get<boolean>('refills.notifySevenDay') === true,
    fiveHourMinimumUsedPercent: Number(cfg.get('refills.fiveHourMinimumUsedPercent') ?? 50),
    sevenDayMinimumUsedPercent: Number(cfg.get('refills.sevenDayMinimumUsedPercent') ?? 1),
    mutedInWindow: extensionContext?.workspaceState.get<boolean>(MUTE_KEY) === true
  };
}

export function initRefillService(context: vscode.ExtensionContext): void {
  extensionContext = context;
  events = [];
  void readLedger(getConfig().stateDirectory)
    .then(ledger => { events = ledger.events; })
    .catch(() => logPromptFuel('Reading the refill ledger failed'));
}

const providerHome = (provider: RefillProvider): string =>
  provider === 'codex' ? codexHomeFingerprint() : claudeHomeFingerprint();

/**
 * The ledger is shared by every window of one installation, and windows can point at different
 * provider homes. A window only shows and announces what was recorded for its own.
 */
const ownEvents = (): RefillEvent[] => events.filter(event => event.home === providerHome(event.provider));

export function getRefillContext(): RefillContext {
  const { fiveHour, sevenDay, mutedInWindow } = readPrefs();
  return { events: ownEvents(), prefs: { fiveHour, sevenDay, mutedInWindow } };
}

export async function toggleRefillMute(): Promise<void> {
  await extensionContext?.workspaceState.update(MUTE_KEY, !readPrefs().mutedInWindow);
}

/** Called once per successful live quota fetch with that fetch's raw result. */
export async function observeRefills(provider: RefillProvider, state: ProviderUsageState, accountChanged: boolean): Promise<void> {
  const stateDirectory = getConfig().stateDirectory;
  await observeLiveQuota(stateDirectory, {
    provider,
    home: providerHome(provider),
    readings: liveReadings(provider, state, Date.now()),
    rebaseline: accountChanged
  });
  events = (await readLedger(stateDirectory)).events;
  // Another window may have recorded the refill, so every window looks at the ledger; the claim and age limits stop repeats.
  for (const event of ownEvents()) {
    if (event.provider !== provider || !shouldNotify(event, readPrefs()) || !await claimAlert(stateDirectory, event.id)) continue;
    const label = getConfig().normalizedSources[event.provider]?.label ?? (event.provider === 'claude' ? 'Claude' : 'Codex');
    void vscode.window.showInformationMessage(refillMessage(event, label), 'View Refills', 'Mute in this window')
      .then(choice => {
        if (choice === 'View Refills') void vscode.commands.executeCommand('promptFuel.openDashboard', { focusTab: 'refills' });
        else if (choice === 'Mute in this window') void toggleRefillMute();
      });
  }
}
