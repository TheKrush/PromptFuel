'use strict';

// Preloaded (`node --require`) by the unit and smoke suites so that no test can reach the real
// machine by accident: provider sign-ins, the network, provider executables, or OpenCode's database.
// A test that needs one of these supplies its own stub or its own temporary fixture.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT_KEY = 'PROMPTFUEL_TEST_HOME';

// The runner preloads this file too, then passes its environment to each test process. Reusing the
// root keeps one directory per run; only the process that created it removes it.
let root = process.env[ROOT_KEY];
if (!root) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfuel-test-home-'));
  process.env[ROOT_KEY] = root;
  process.once('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // A leftover empty temporary directory is harmless.
    }
  });
}

process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.APPDATA = path.join(root, 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
delete process.env.OPENCODE_DB;

function refuse(what) {
  return () => {
    throw new Error(`Blocked by test isolation: ${what}. Stub it in the test instead.`);
  };
}

const https = require('node:https');
https.request = refuse('https request');
https.get = refuse('https get');

// Several tests exercise the real request path against a server they start on the loopback address.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const http = require('node:http');
for (const name of ['request', 'get']) {
  const original = http[name];
  http[name] = function (target, ...rest) {
    const host = typeof target === 'string' ? new URL(target).hostname : target.hostname ?? target.host ?? 'localhost';
    if (!LOOPBACK.has(host)) {
      refuse(`http ${name}`)();
    }
    return original.call(this, target, ...rest);
  };
}
globalThis.fetch = refuse('fetch');

// The test runner itself starts Node processes, so only other programs are refused.
const childProcess = require('node:child_process');
for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const original = childProcess[name];
  childProcess[name] = function (command, ...rest) {
    if (command !== process.execPath) {
      refuse(`${name} ${path.basename(String(command))}`)();
    }
    return original.call(this, command, ...rest);
  };
}
childProcess.exec = refuse('exec');
childProcess.execSync = refuse('execSync');
