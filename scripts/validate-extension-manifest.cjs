const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
let exitCode = 0;

function fail(message) {
  console.error(`FAIL: ${message}`);
  exitCode = 1;
}

if (pkg.name !== 'prompt-fuel') fail(`name is ${JSON.stringify(pkg.name)}`);
if (pkg.displayName !== 'PromptFuel') fail(`displayName is ${JSON.stringify(pkg.displayName)}`);
if (pkg.publisher !== 'thekrush') fail(`publisher is ${JSON.stringify(pkg.publisher)}`);
if (pkg.private === true) fail('package must not be private');
if (pkg.icon !== 'assets/icon.png') fail(`icon is ${JSON.stringify(pkg.icon)}`);
if (pkg.repository?.url !== 'https://github.com/TheKrush/PromptFuel.git') fail('repository.url is not PromptFuel');
if (pkg.bugs?.url !== 'https://github.com/TheKrush/PromptFuel/issues') fail('bugs.url is not PromptFuel');
if (pkg.homepage !== 'https://github.com/TheKrush/PromptFuel#readme') fail('homepage is not PromptFuel');

// Commands, settings and views are pinned by smoke-extension-surface.cjs.

const forbiddenPattern = /AgentBridge|agentBridge|agentbridge|AGENTBRIDGE|issueInbox|simulateReset|notifications\.reset/;
for (const relative of ['package.json', 'src', 'scripts']) {
  const root = path.join(repo, relative);
  if (!fs.existsSync(root)) continue;
  for (const file of walk(root)) {
    if (!/\.(ts|cjs|json)$/.test(file)) continue;
    if (path.relative(repo, file) === path.join('scripts', 'validate-extension-manifest.cjs')) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (forbiddenPattern.test(text)) {
      fail(`forbidden copied reference token remains in ${path.relative(repo, file)}`);
    }
  }
}

for (const file of ['LICENSE', 'CHANGELOG.md', 'SECURITY.md', 'SUPPORT.md', 'assets/icon.png']) {
  if (!fs.existsSync(path.join(repo, file))) fail(`required PromptFuel identity file missing: ${file}`);
}

if (exitCode === 0) {
  console.log('PASS: Extension manifest is valid.');
  console.log(`  name:        ${pkg.name}`);
  console.log(`  displayName: ${pkg.displayName}`);
  console.log(`  publisher:   ${pkg.publisher}`);
}

process.exit(exitCode);

function* walk(root) {
  const stat = fs.statSync(root);
  if (stat.isFile()) {
    yield root;
    return;
  }
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === '.git') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else {
      yield full;
    }
  }
}
