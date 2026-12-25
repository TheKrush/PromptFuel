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

const commands = pkg.contributes?.commands ?? [];
const expectedCommands = new Set([
  'promptFuel.openDashboard',
  'promptFuel.refresh',
  'promptFuel.openDataFolder',
  'promptFuel.showAvailableUsageMeters',
  'promptFuel.showUsageOverview'
]);
for (const command of commands) {
  if (!command.command?.startsWith('promptFuel.')) fail(`command ${command.command} is not promptFuel namespaced`);
  if (!command.title?.startsWith('PromptFuel:')) fail(`command title ${command.title} is not PromptFuel branded`);
  // The hidden ownership query is the one intended exception.
  if (command.command !== 'promptFuel.bonusFuel.getNotificationOwnership' && /issue|draft|simulateReset|notification/i.test(command.command)) fail(`forbidden command ${command.command}`);
}
for (const command of expectedCommands) {
  if (!commands.some(entry => entry.command === command)) fail(`missing command ${command}`);
}

const activationEvents = pkg.activationEvents ?? [];
for (const event of [
  'onStartupFinished',
  'onCommand:promptFuel.openDashboard',
  'onCommand:promptFuel.refresh',
  'onCommand:promptFuel.openDataFolder',
  'onCommand:promptFuel.showAvailableUsageMeters',
  'onCommand:promptFuel.showUsageOverview'
]) {
  if (!activationEvents.includes(event)) fail(`missing activation event ${event}`);
}

const properties = pkg.contributes?.configuration?.properties ?? {};
const expectedSettings = [
  'promptFuel.sources',
  'promptFuel.refreshIntervalMinutes',
  'promptFuel.statusBarDensity',
  'promptFuel.statusBarClickAction',
  'promptFuel.statusBarCompactShowCredits',
  'promptFuel.statusBarCompactShowExtraUsage',
  'promptFuel.sidebarShowSourceTags',
  'promptFuel.opencode.enabled',
  'promptFuel.snapshot.enabled',
  'promptFuel.snapshot.machineLabel',
  'promptFuel.snapshot.foldedMachines',
  'promptFuel.snapshot.path',
  'promptFuel.weekStartsOn',
  'promptFuel.showExtraUsage',
  'promptFuel.visibleUsageMeters',
  'promptFuel.refills.notifyFiveHour',
  'promptFuel.refills.notifySevenDay',
  'promptFuel.refills.fiveHourMinimumUsedPercent',
  'promptFuel.refills.sevenDayMinimumUsedPercent',
  'promptFuel.bonusFuel.enabled',
  'promptFuel.bonusFuel.notifications',
  'promptFuel.bonusFuel.providers',
  'promptFuel.bonusFuel.expiryReminderDays',
  'promptFuel.bonusFuel.intervalMinutes'
];
const removedSettings = [
  'promptFuel.stateDirectory',
  'promptFuel.claudeProjectsPath',
  'promptFuel.codexSessionsPath',
  'promptFuel.refreshIntervalSeconds',
  'promptFuel.authenticatedQuota.enabled',
  'promptFuel.statusMode',
  ['promptFuel.snapshot.remote', 'La', 'nes'].join(''),
  ['promptFuel.snapshot.statusBar', 'La', 'nes'].join('')
];
for (const key of Object.keys(properties)) {
  if (!key.startsWith('promptFuel.')) fail(`setting ${key} is not promptFuel namespaced`);
  if (/issueInbox|notifications\.reset|developerMode/i.test(key)) fail(`forbidden setting ${key}`);
}
const settingKeys = Object.keys(properties).sort();
if (JSON.stringify(settingKeys) !== JSON.stringify([...expectedSettings].sort())) {
  fail(`public settings must be exactly ${expectedSettings.join(', ')}; got ${settingKeys.join(', ')}`);
}
for (const key of expectedSettings) {
  if (!Object.prototype.hasOwnProperty.call(properties, key)) fail(`missing setting ${key}`);
}
const fuelViews = pkg.contributes?.views?.promptFuel ?? [];
if (fuelViews.length !== 1) fail('exactly one Fuel view must be contributed');
if (fuelViews[0]?.id !== 'promptFuel.sidebar') fail('the Fuel view id must stay promptFuel.sidebar');
if (fuelViews[0]?.type !== 'webview') fail('the Fuel view must be a webview view');
const densitySetting = properties['promptFuel.statusBarDensity'];
if (densitySetting?.type !== 'string') fail('promptFuel.statusBarDensity must be a string setting');
if (JSON.stringify(densitySetting?.enum ?? []) !== JSON.stringify(['standard', 'compact', 'summary'])) {
  fail('promptFuel.statusBarDensity enum must be standard, compact, summary');
}
if (densitySetting?.default !== 'standard') fail('promptFuel.statusBarDensity default must be standard');
const compactCreditsSetting = properties['promptFuel.statusBarCompactShowCredits'];
if (compactCreditsSetting?.type !== 'boolean') fail('promptFuel.statusBarCompactShowCredits must be a boolean setting');
if (compactCreditsSetting?.default !== true) fail('promptFuel.statusBarCompactShowCredits default must be true');
const compactExtraUsageSetting = properties['promptFuel.statusBarCompactShowExtraUsage'];
if (compactExtraUsageSetting?.type !== 'boolean') fail('promptFuel.statusBarCompactShowExtraUsage must be a boolean setting');
if (compactExtraUsageSetting?.default !== true) fail('promptFuel.statusBarCompactShowExtraUsage default must be true');
const clickActionSetting = properties['promptFuel.statusBarClickAction'];
if (JSON.stringify(clickActionSetting?.enum ?? []) !== JSON.stringify(['dashboard', 'overview'])) {
  fail('promptFuel.statusBarClickAction enum must be dashboard, overview');
}
if (clickActionSetting?.default !== 'dashboard') fail('promptFuel.statusBarClickAction default must be dashboard');
const sidebarTagsSetting = properties['promptFuel.sidebarShowSourceTags'];
if (sidebarTagsSetting?.type !== 'boolean') fail('promptFuel.sidebarShowSourceTags must be a boolean setting');
if (sidebarTagsSetting?.default !== true) fail('promptFuel.sidebarShowSourceTags default must be true');
const weekStartsOnSetting = properties['promptFuel.weekStartsOn'];
if (weekStartsOnSetting?.type !== 'string') fail('promptFuel.weekStartsOn must be a string setting');
if (JSON.stringify(weekStartsOnSetting?.enum ?? []) !== JSON.stringify(['sunday', 'monday', 'saturday'])) {
  fail('promptFuel.weekStartsOn enum must be sunday, monday, saturday');
}
if (weekStartsOnSetting?.default !== 'sunday') fail('promptFuel.weekStartsOn default must be sunday');
if (!/display order only/i.test(String(weekStartsOnSetting?.description || ''))) fail('promptFuel.weekStartsOn description must stay display-order only');
const showExtraUsageSetting = properties['promptFuel.showExtraUsage'];
if (showExtraUsageSetting?.type !== 'boolean') fail('promptFuel.showExtraUsage must be a boolean setting');
if (showExtraUsageSetting?.default !== true) fail('promptFuel.showExtraUsage default must be true');
const visibleUsageMetersSetting = properties['promptFuel.visibleUsageMeters'];
if (visibleUsageMetersSetting?.type !== 'array') fail('promptFuel.visibleUsageMeters must be an array setting');
if (visibleUsageMetersSetting?.items?.type !== 'string') fail('promptFuel.visibleUsageMeters items must be strings');
if (!Array.isArray(visibleUsageMetersSetting?.default) || visibleUsageMetersSetting.default.length !== 0) {
  fail('promptFuel.visibleUsageMeters default must be an empty array');
}
for (const oldKey of removedSettings) {
  if (Object.prototype.hasOwnProperty.call(properties, oldKey)) fail(`removed public setting remains: ${oldKey}`);
}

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
  console.log(`  commands:    ${commands.length}`);
  console.log(`  settings:    ${Object.keys(properties).length}`);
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
