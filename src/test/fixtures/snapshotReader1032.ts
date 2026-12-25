// Frozen copy of the snapshot checks PromptFuel 1.0.32 shipped with (src/snapshot/readMachineSnapshots.ts at v1.0.32).
// It proves that installed copies still accept what this version writes. Do not update it with the product code.
import { sanitizeOpenAiCredits } from '../../quota/openAiCredits';
import {
  isSupportedSchemaVersion, sanitizeRefreshIntervalSeconds,
  SNAPSHOT_SCHEMA_V1,
  type PromptFuelMachineSnapshotProvider,
  type PromptFuelMachineSnapshotV2,
  type SnapshotProviderUsageV2,
  type SnapshotBucketModel,
  type SnapshotUsageMeter
} from '../../snapshot/types';

/** What 1.0.32 makes of a snapshot file's content. Undefined means it rejects the whole file. */
export function readAsPromptFuel1032(content: string): PromptFuelMachineSnapshotV2 | undefined {
  const parsed: unknown = JSON.parse(content);
  return hasForbiddenContent(parsed) ? undefined : validateSnapshotPayload(parsed);
}

const FORBIDDEN_FIELD_NAMES = new Set([
  'sessionId', 'session_id', 'token', 'apiKey', 'api_key',
  'credentials', 'authHeader', 'auth_header', 'prompt',
  'response', 'transcript', 'sessionToken', 'credential',
  'accessToken', 'refreshToken', 'authorization', 'auth',
  'secret', 'password', 'workspace', 'cwd', 'transcriptPath',
  'providerPayload', 'rawProviderPayload', 'rawPayload', 'payload'
]);

const FORBIDDEN_NORMALIZED_KEY_RULES: ReadonlyArray<(key: string) => boolean> = [
  key => key === 'token' || key.endsWith('token'),
  key => key.includes('credential'),
  key => key.includes('secret'),
  key => key.includes('password'),
  key => key === 'auth' || key.startsWith('auth') || key.endsWith('auth'),
  key => key.includes('prompt'),
  key => key.includes('response'),
  key => key.includes('transcript'),
  key => key === 'session' || key.startsWith('session'),
  key => key === 'workspace' || key.startsWith('workspace') || key === 'cwd' || key.startsWith('cwd'),
  key => key === 'payload' || key.includes('providerpayload') || key.includes('rawpayload')
];

const PATH_LIKE_PATTERNS: RegExp[] = [
  /[A-Za-z]:[\\/]/,
  /^\\\\/,
  /(^|[\s"'`])\/(home|Users|var|tmp|mnt|Volumes|opt|etc|private|workspace)\//,
  /(^|[\s"'`])~[\\/]/,
  /(^|[\s"'`])\.\.?[\\/]/,
];

function isForbiddenFieldName(key: string): boolean {
  if (FORBIDDEN_FIELD_NAMES.has(key)) {
    return true;
  }

  const normalized = key.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  return FORBIDDEN_NORMALIZED_KEY_RULES.some(rule => rule(normalized));
}

function containsForbiddenValue(value: unknown, visited: Set<unknown>): boolean {
  if (visited.has(value)) {
    return false;
  }
  visited.add(value);

  if (typeof value === 'string') {
    for (const pattern of PATH_LIKE_PATTERNS) {
      if (pattern.test(value)) {
        return true;
      }
    }
    if (/sess_[a-zA-Z0-9]/.test(value)) {
      return true;
    }
    return false;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsForbiddenValue(item, visited)) {
        return true;
      }
    }
    return false;
  }

  if (typeof value === 'object' && value !== null) {
    for (const [key, val] of Object.entries(value)) {
      if (isForbiddenFieldName(key)) {
        return true;
      }
      if (containsForbiddenValue(val, visited)) {
        return true;
      }
    }
  }

  return false;
}

function hasForbiddenContent(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== 'object') {
    return false;
  }
  return containsForbiddenValue(parsed, new Set());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// V1 is the current public snapshot schema baseline.
// Legacy private dev versions (V2/V3) are no longer supported for reading.

const SNAPSHOT_SCHEMA_CURRENT = SNAPSHOT_SCHEMA_V1;

function isValidSnapshotProviderV1(value: unknown): value is PromptFuelMachineSnapshotProvider {
  if (!isObject(value)) {
    return false;
  }
  const provider = value.provider;
  if (provider !== 'claude' && provider !== 'codex') {
    return false;
  }
  const source = value.source;
  if (typeof source !== 'string' ||
    !['authenticated', 'localSession', 'hook', 'snapshot', 'cache', 'stale', 'unknown'].includes(source)) {
    return false;
  }
  const sourceConfidence = value.sourceConfidence;
  if (typeof sourceConfidence !== 'string' ||
    !['trustedCompletedTurnUsage', 'correlatedDayBucket', 'mixedDayBucket', 'quotaState', 'snapshotOnly', 'apiEquivalentEstimate', 'unavailable'].includes(sourceConfidence)) {
    return false;
  }
  if (typeof value.stale !== 'boolean') {
    return false;
  }
  return typeof value.sourceLabel === 'string';
}

function isValidSnapshotProviderV2(value: unknown): value is SnapshotProviderUsageV2 {
  if (!isValidSnapshotProviderV1(value)) {
    return false;
  }

  const v2 = value as unknown as Record<string, unknown>;
  if (v2.openAiCredits !== undefined && (v2.provider !== 'codex' || !sanitizeOpenAiCredits(v2.openAiCredits))) return false;
  // Unrecognized provider-entry fields are ignored (forward-compatible), not rejected.
  // Known fields are still type-validated below; malformed known fields still reject.

  if (v2.fiveHourResetAtEpochSeconds !== undefined && typeof v2.fiveHourResetAtEpochSeconds !== 'number') {
    return false;
  }
  if (v2.sevenDayResetAtEpochSeconds !== undefined && typeof v2.sevenDayResetAtEpochSeconds !== 'number') {
    return false;
  }

  if (v2.meters !== undefined) {
    if (!Array.isArray(v2.meters)) {
      return false;
    }
    for (const meter of v2.meters) {
      if (!isValidSnapshotUsageMeter(meter)) {
        return false;
      }
    }
  }

  if (v2.historyBuckets !== undefined) {
    if (!Array.isArray(v2.historyBuckets)) {
      return false;
    }
    for (const bucket of v2.historyBuckets) {
      if (!isObject(bucket)) {
        return false;
      }
      if (typeof bucket.dateKey !== 'string' || !bucket.dateKey) {
        return false;
      }
      const allowedBucketFields = ['dateKey', 'inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens', 'reasoningOutputTokens', 'requests', 'messages', 'turns', 'sourceConfidence', 'models'];
      for (const key of Object.keys(bucket)) {
        if (!allowedBucketFields.includes(key)) {
          return false;
        }
      }
      if (bucket.models !== undefined) {
        if (!Array.isArray(bucket.models)) {
          return false;
        }
        for (const model of bucket.models) {
          if (!isValidSnapshotModelContribution(model)) {
            return false;
          }
        }
      }
    }
  }

  return true;
}

function isValidSnapshotUsageMeter(value: unknown): value is SnapshotUsageMeter {
  if (!isObject(value)) {
    return false;
  }
  if (typeof value.id !== 'string' || !value.id) {
    return false;
  }
  if (typeof value.label !== 'string' || !value.label) {
    return false;
  }
  if (!['account', 'model', 'modelFamily', 'unknown'].includes(String(value.scope))) {
    return false;
  }
  // Unrecognized meter fields are ignored (forward-compatible); known fields are still type-validated.
  for (const key of Object.keys(value)) {
    if (['windowSeconds', 'usedPercent', 'resetAtEpochSeconds', 'expiresAtEpochSeconds'].includes(key) && value[key] !== undefined && typeof value[key] !== 'number') {
      return false;
    }
    if (['rollup', 'temporary'].includes(key) && value[key] !== undefined && typeof value[key] !== 'boolean') {
      return false;
    }
  }
  return true;
}

function isValidSnapshotModelContribution(value: unknown): value is SnapshotBucketModel {
  if (!isObject(value)) {
    return false;
  }
  if (typeof value.model !== 'string' || !value.model) {
    return false;
  }
  const allowedMcFields = [
    'model',
    'inputTokens',
    'outputTokens',
    'cacheCreationTokens',
    'cacheReadTokens',
    'reasoningOutputTokens',
    'requests',
    'messages',
    'turns'
  ];
  for (const key of Object.keys(value)) {
    if (!allowedMcFields.includes(key)) {
      return false;
    }
    if (key !== 'model' && typeof value[key] !== 'number') {
      return false;
    }
  }
  return true;
}

function validateSnapshotPayload(obj: unknown): PromptFuelMachineSnapshotV2 | undefined {
  if (!isObject(obj)) {
    return undefined;
  }

  const fromVersion = obj.schemaVersion as number;
  if (!isSupportedSchemaVersion(fromVersion)) {
    return undefined;
  }

  const genAt = obj.generatedAtEpochMs;
  if (typeof genAt !== 'number' || !Number.isFinite(genAt) || genAt <= 0) {
    return undefined;
  }

  if (typeof obj.machineLabel !== 'string' || !obj.machineLabel) {
    return undefined;
  }

  if (typeof obj.writerVersion !== 'string' || !obj.writerVersion) {
    return undefined;
  }

  const generatedAtEpochMs = obj.generatedAtEpochMs as number;

  let providerUsage: SnapshotProviderUsageV2[] | undefined;
  if (obj.providerUsage !== undefined) {
    if (!Array.isArray(obj.providerUsage)) {
      return undefined;
    }
    providerUsage = [];
    for (const item of obj.providerUsage) {
      if (!isValidSnapshotProviderV2(item)) {
        return undefined;
      }
      providerUsage.push(item as SnapshotProviderUsageV2);
    }
  }

  // An unusable cadence value is dropped; it never rejects the snapshot.
  const refreshIntervalSeconds = sanitizeRefreshIntervalSeconds(obj.refreshIntervalSeconds);

  const snap: PromptFuelMachineSnapshotV2 = {
    schemaVersion: SNAPSHOT_SCHEMA_CURRENT,
    writerVersion: String(obj.writerVersion),
    generatedAtEpochMs,
    machineLabel: obj.machineLabel as string,
    ...(refreshIntervalSeconds !== undefined ? { refreshIntervalSeconds } : {}),
    ...(providerUsage !== undefined ? { providerUsage } : {}),
  };

  return snap;
}
