import * as crypto from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

// Single source of truth for where the Codex home directory lives.
//
// Independent PromptFuel instances (for example two VS Code environments on
// one machine) select their Codex environment through the standard CODEX_HOME
// environment variable, which the environment's launcher sets before VS Code
// starts. When CODEX_HOME is unset or empty, the historical ~/.codex default
// applies, so existing single-instance installs behave exactly as before.
//
// An explicitly selected home is used as-is: a missing or unreadable home
// degrades to a not-found read at the call site (auth failures surface as
// not_configured/auth_expired, session scans report unavailable) and never
// falls back to another environment's default home. Only the emptiness check
// trims; a configured value's bytes are otherwise preserved.

/** Historical default home: `~/.codex`. */
export function defaultCodexHome(): string {
  return path.join(os.homedir(), '.codex');
}

/**
 * Resolve the active Codex home: `CODEX_HOME` when set to a non-blank value,
 * otherwise `~/.codex`. The optional `env` parameter is a test seam; production
 * call sites rely on the default (`process.env`).
 */
export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return configured;
  }
  return defaultCodexHome();
}

/** The selected home when it is not `~/.codex`, for the status tooltip; otherwise undefined. */
export function nonDefaultCodexHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const isDefault = codexHomeFingerprint(env) === codexHomeFingerprint({ ...env, CODEX_HOME: undefined });
  return isDefault ? undefined : resolveCodexHome(env);
}

/** `<resolved home>/sessions` — the tree scanned for local Codex history. */
export function resolveCodexSessionsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveCodexHome(env), 'sessions');
}

/** `<resolved home>/auth.json` — the Codex auth file reused for quota and analytics. */
export function resolveCodexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveCodexHome(env), 'auth.json');
}

/**
 * Short, opaque identity of the selected Codex home, stamped onto cached
 * Codex-derived state (quota and analytics caches) so a cache written for one home
 * is never shown as another home's data after CODEX_HOME changes inside a single
 * VS Code storage context. It identifies a directory, never an account or credential.
 */
export function codexHomeFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  let home = path.resolve(resolveCodexHome(env));
  if (process.platform === 'win32') {
    home = home.toLowerCase();
  }
  return crypto.createHash('sha256').update(home).digest('hex').slice(0, 16);
}

/**
 * True when a cache stamped with `stamp` belongs to the currently selected home.
 * Caches written before the stamp existed carry none; they were necessarily
 * produced for the historical default home, so they match only while that default
 * is selected.
 */
export function cacheMatchesCodexHome(stamp: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const current = codexHomeFingerprint(env);
  if (typeof stamp === 'string') {
    return stamp === current;
  }
  const defaultEnv: NodeJS.ProcessEnv = { ...env };
  delete defaultEnv.CODEX_HOME;
  return current === codexHomeFingerprint(defaultEnv);
}
