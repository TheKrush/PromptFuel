import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

// Runs the real request code against a loopback server: `https` is routed to `http` before any
// application module loads. The credential is synthetic and lives in a temporary directory.
type Behaviour = 'ok' | 'cutBody' | 'cutRateLimited' | 'stall' | 'trickle' | 'cutHeaders';

describe('authenticated quota fetch over an interrupted connection', () => {
  let behaviour: Behaviour = 'ok';
  let requests = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let root = '';
  let server: http.Server;
  let quota: typeof import('../providers/authenticatedQuota');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const Module = require('node:module');
  const originalLoad = Module._load;

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfuel-fetch-cut-'));
    await fs.mkdir(path.join(root, '.claude'), { recursive: true });
    await fs.writeFile(path.join(root, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'synthetic-token' } }));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    delete process.env.CLAUDE_CONFIG_DIR;

    server = http.createServer((_req, res) => {
      requests++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      res.on('close', () => { inFlight--; });
      const body = JSON.stringify({ five_hour: { utilization: 30, resets_at: new Date(Date.now() + 3600000).toISOString() } });
      if (behaviour === 'ok') { res.end(body); return; }
      if (behaviour === 'cutHeaders') { res.socket?.destroy(); return; }
      const status = behaviour === 'cutRateLimited' ? 429 : 200;
      // The trickle is chunked so that each byte reaches the client and keeps the idle timeout from firing.
      res.writeHead(status, { ...(behaviour === 'trickle' ? {} : { 'content-length': '1000' }), ...(status === 429 ? { 'retry-after': '120' } : {}) });
      res.write('{"five_hour":');
      if (behaviour === 'cutBody' || behaviour === 'cutRateLimited') { setTimeout(() => res.socket?.destroy(), 20); }
      if (behaviour === 'trickle') {
        const timer = setInterval(() => res.write(' '), 1000);
        res.on('close', () => clearInterval(timer));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const httpsStub = {
      request: (_url: string, options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void) =>
        http.request(`http://127.0.0.1:${port}/`, { ...options, agent: false }, onResponse)
    };
    Module._load = function (request: string, ...args: unknown[]) {
      if (request === 'node:https' || request === 'https') { return httpsStub; }
      return originalLoad.call(this, request, ...args);
    };
    delete require.cache[require.resolve('../providers/authenticatedQuota')];
    quota = require('../providers/authenticatedQuota');
  });

  after(async () => {
    Module._load = originalLoad;
    server.closeAllConnections();
    server.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  async function fetchClaude() {
    return (await quota.fetchAuthenticatedQuota('claude'));
  }

  it('settles a body cut off after the headers and succeeds on the next fetch', { timeout: 8000 }, async () => {
    behaviour = 'cutBody';
    const cut = await fetchClaude();
    assert.equal(cut.success, false);
    assert.equal(cut.state.authenticatedStatus, 'network_error');
    behaviour = 'ok';
    assert.equal((await fetchClaude()).success, true);
    assert.equal(maxInFlight, 1);
  });

  it('keeps the status and Retry-After of a cut-off rate limit response', { timeout: 8000 }, async () => {
    behaviour = 'cutRateLimited';
    const outcome = await fetchClaude();
    assert.equal(outcome.state.authenticatedHttpStatus, 429);
    assert.equal(outcome.retryAfterSeconds, 120);
  });

  it('settles a connection dropped before the headers', { timeout: 8000 }, async () => {
    behaviour = 'cutHeaders';
    assert.equal((await fetchClaude()).state.authenticatedStatus, 'network_error');
  });

  it('bounds a response that goes silent', { timeout: 9000 }, async () => {
    behaviour = 'stall';
    const before = requests;
    assert.equal((await fetchClaude()).success, false);
    assert.equal(requests, before + 1, 'no retry inside the fetch');
  });

  it('bounds a response that never finishes but stays active', { timeout: 14000 }, async () => {
    behaviour = 'trickle';
    const started = Date.now();
    assert.equal((await fetchClaude()).success, false);
    const elapsed = Date.now() - started;
    assert.ok(elapsed > 8000 && elapsed < 12000, `settled by the hard deadline, after ${elapsed} ms`);
  });
});
