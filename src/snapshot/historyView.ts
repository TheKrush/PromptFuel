import type { ClaudeUsageHistory } from '../providers/claudeDayBucketScanner';
import type { CodexCorrelatedHistory } from '../providers/codexCorrelatedDayBucketScanner';
import type { MachineFoldMap } from './machineFold';
import { foldMachinesIntoLocalHistory, type LocalHistorySupplementResult } from './selfArchiveSupplement';
import type { SanitizedHistorySource } from './types';

export interface HistoryViewContext {
  machineLabel?: string;
  archiveSources: SanitizedHistorySource[];
  folds: MachineFoldMap;
}

/**
 * Builds the displayed (folded) local history from the RAW history on demand. It never
 * stores or returns anything that is fed back into the raw history, which is the archive
 * writer's input and is re-supplemented on every refresh stage. The last result is memoized
 * by the identity of the raw histories and the context, so any new scan stage, refresh, or
 * config change recomputes from raw and a removed mapping restores the original totals.
 */
export function createHistoryViewBuilder(): (
  claude: ClaudeUsageHistory | undefined,
  codex: CodexCorrelatedHistory | undefined,
  context: HistoryViewContext | undefined
) => LocalHistorySupplementResult {
  let cached: {
    claude: ClaudeUsageHistory | undefined;
    codex: CodexCorrelatedHistory | undefined;
    context: HistoryViewContext | undefined;
    view: LocalHistorySupplementResult;
  } | undefined;

  return (claude, codex, context) => {
    if (cached && cached.claude === claude && cached.codex === codex && cached.context === context) {
      return cached.view;
    }
    const view: LocalHistorySupplementResult = context && context.folds.size > 0
      ? foldMachinesIntoLocalHistory({
        machineLabel: context.machineLabel,
        archiveSources: context.archiveSources,
        folds: context.folds,
        claudeUsageHistory: claude,
        codexCorrelatedHistory: codex
      })
      : { claudeUsageHistory: claude, codexCorrelatedHistory: codex };
    cached = { claude, codex, context, view };
    return view;
  };
}
