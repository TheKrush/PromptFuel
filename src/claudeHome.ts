import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

// Single source of truth for where the Claude Code configuration directory lives.
//
// Claude Code moves its credentials and session history under CLAUDE_CONFIG_DIR when
// that variable is set; otherwise ~/.claude applies. As with CODEX_HOME, an explicitly
// selected directory is used as-is: if it is missing or unreadable, reads fail at the
// call site and never fall back to the default directory.

/** Default directory: `~/.claude`. */
export function defaultClaudeHome(): string {
  return path.join(os.homedir(), '.claude');
}

/** `CLAUDE_CONFIG_DIR` when set to a non-blank value, otherwise `~/.claude`. */
export function resolveClaudeHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured;
  }
  return defaultClaudeHome();
}

/** `<resolved directory>/projects` — the session transcript tree. */
export function resolveClaudeProjectsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveClaudeHome(env), 'projects');
}

/** `<resolved directory>/.credentials.json` — reused for the quota request. */
export function resolveClaudeCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveClaudeHome(env), '.credentials.json');
}

function fingerprintDirectory(dirPath: string): string {
  let resolved = path.resolve(dirPath);
  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase();
  }
  return crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 16);
}

/** Short, opaque identity of the selected directory, stamped onto cached Claude quota. */
export function claudeHomeFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  return fingerprintDirectory(resolveClaudeHome(env));
}

/** Unstamped caches predate directory selection, so they belong to the default only. */
export function cacheMatchesClaudeHome(stamp: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const current = claudeHomeFingerprint(env);
  return typeof stamp === 'string' ? stamp === current : current === fingerprintDirectory(defaultClaudeHome());
}

/**
 * Whether a status line / hook bridge file belongs to the selected directory. A writer names
 * its directory in `claudeConfigDir`; a file without it is trusted by the default directory only.
 */
export function bridgeMatchesClaudeHome(configDir: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (configDir === undefined) {
    return claudeHomeFingerprint(env) === fingerprintDirectory(defaultClaudeHome());
  }
  return typeof configDir === 'string' && configDir.trim().length > 0
    && fingerprintDirectory(configDir) === claudeHomeFingerprint(env);
}

/** The selected directory when it is not `~/.claude`, for the status tooltip; otherwise undefined. */
export function nonDefaultClaudeHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return claudeHomeFingerprint(env) === fingerprintDirectory(defaultClaudeHome()) ? undefined : resolveClaudeHome(env);
}
