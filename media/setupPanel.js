// @ts-check
(function () {
  'use strict';
  // @ts-ignore provided by the VS Code webview host
  const vscode = acquireVsCodeApi();
  const root = /** @type {HTMLElement} */ (document.getElementById('page'));
  const pages = /** @type {Record<string, {render: (model: any, rejected?: boolean) => void, update?: (model: any) => void}>} */ ({});

  /** Text is always set through textContent; no model value is parsed as HTML. */
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (key === 'on') {
        for (const [type, handler] of Object.entries(value)) node.addEventListener(type, handler);
      } else if (key === 'text') {
        node.textContent = String(value);
      } else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden') {
        node[key] = value;
      } else {
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child !== null && child !== undefined) node.append(child);
    }
    return node;
  }

  const post = (command, extra) => vscode.postMessage(Object.assign({ command }, extra || {}));
  const button = (text, onClick, secondary) =>
    el('button', { type: 'button', class: secondary ? 'secondary' : '', text, on: { click: onClick } });
  const field = (text, control, className) => el('label', { class: 'stack ' + (className || '') }, el('span', { text }), control);
  const select = (options, current, onChange) => {
    const node = el('select', { on: { change: onChange } },
      ...options.map(([value, text]) => el('option', { value, text })));
    /** @type {HTMLSelectElement} */ (node).value = current;
    return node;
  };

  // ---- Agent Instructions ----
  let agent;

  function agentDraft() {
    return {
      machine: agent.machine.value,
      provider: agent.provider.value,
      pool: agent.pool.value,
      thresholds: { conserve: agent.conserve.value, checkpoint: agent.checkpoint.value, stop: agent.stop.value },
      custom: agent.custom.value
    };
  }

  function updateAgent(model) {
    agent.error.textContent = model.error;
    agent.preview.textContent = model.enabled
      ? model.preview || 'Fix the thresholds to see the instructions.'
      : 'Enable snapshot writing to generate instructions.';
    agent.copy.disabled = !model.preview;
    const selected = model.machines.find(item => item.fileName === model.machine);
    const unready = model.enabled && (selected ? selected.readiness !== 'ok' : model.machines.every(item => item.readiness !== 'ok'));
    agent.stale.hidden = !unready;
    agent.staleText.textContent = selected && selected.readiness === 'missing'
      ? 'No compact snapshot has been written for this machine yet.'
      : 'There is no fresh reading for this selection.';
  }

  pages.agent = {
    render(model) {
      const changed = () => post('agentDraft', { draft: agentDraft() });
      const number = value => el('input', { type: 'number', min: 1, max: 99, step: 1, value, on: { input: changed } });
      agent = {
        machine: select(
          [...model.machines.map(item => [item.fileName, item.label + (item.isSelf ? ' (this machine)' : '')]), ['', 'Several machines: the agent picks its own']],
          model.machine, changed),
        provider: select([['auto', 'Match the running agent'], ['claude', 'Claude'], ['codex', 'Codex']], model.options.provider, changed),
        pool: select([['both', '5h and 7d windows'], ['5h', '5h window only'], ['7d', '7d window only']], model.options.pool, changed),
        conserve: number(model.options.thresholds.conserve),
        checkpoint: number(model.options.thresholds.checkpoint),
        stop: number(model.options.thresholds.stop),
        custom: el('textarea', { rows: 2, maxlength: 2000, value: model.options.custom, on: { input: changed } }),
        error: el('div', { class: 'error', role: 'alert' }),
        preview: el('pre', { tabindex: 0, 'aria-label': 'Instruction preview' }),
        copy: el('button', { type: 'button', text: 'Copy Agent Instructions', on: { click: () => post('agentCopy', { draft: agentDraft() }) } }),
        copied: el('span', { class: 'muted', role: 'status' }),
        staleText: el('span', {}),
        stale: null
      };
      agent.stale = el('div', { class: 'banner' }, agent.staleText,
        el('span', { text: ' The instructions stay usable: agents are told to treat missing or stale readings as unknown. ' }),
        button('Refresh', () => post('refresh'), true));

      root.replaceChildren(
        el('h1', { text: 'Agent Instructions' }),
        el('p', { class: 'muted', text: 'Copy a block that teaches your coding agent to read how much allowance is left. PromptFuel never edits instruction files or runs agents.' }),
        model.enabled ? '' : el('div', { class: 'banner' },
          el('span', { text: 'Snapshot writing is off, so there is no compact file for an agent to read. ' }),
          button('Enable snapshot writing', () => post('enableSnapshots'))),
        agent.stale,
        el('p', {}, el('span', { text: 'Compact snapshot folder: ' }), el('code', { text: model.compactDir })),
        el('div', { class: 'row' }, button('Change folder', () => post('openSnapshotSettings'), true)),
        el('div', { class: 'row' }, field('Machine', agent.machine, 'grow'), field('Provider', agent.provider, 'grow'), field('Allowance', agent.pool, 'grow')),
        el('h2', { text: 'Thresholds (percent remaining)' }),
        el('div', { class: 'row' }, field('Conserve', agent.conserve), field('Checkpoint', agent.checkpoint), field('Stop new work', agent.stop),
          button('Reset defaults (30 / 10 / 1)', () => {
            agent.conserve.value = 30; agent.checkpoint.value = 10; agent.stop.value = 1; changed();
          }, true)),
        agent.error,
        field('Additional preferences (optional)', agent.custom),
        el('h2', { text: 'Preview' }),
        agent.preview,
        el('div', { class: 'row' }, agent.copy, agent.copied),
        el('p', { class: 'muted', text: 'Paste into a persistent guidance file (such as AGENTS.md or CLAUDE.md) or into an ordinary agent conversation. The folder path can contain your user name, so check it before committing the text to a shared repository.' })
      );
      updateAgent(model);
    },
    update: updateAgent
  };

  // ---- Settings and first-run setup ----
  function control(key) {
    return (value, extra) => post('setSetting', Object.assign({ key, value }, extra || {}));
  }
  const toggle = (checked, text, onChange) =>
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked, on: { change: event => onChange(event.target.checked) } }), el('span', { text }));
  const settingToggle = (model, key, text) => toggle(model.values[key] === true, text, control(key));
  const settingSelect = (model, key, text, options) => {
    const node = select(options, String(model.values[key]), event => control(key)(event.target.value));
    return field(text, node);
  };
  const settingInput = (model, key, text, type) => field(text, el('input', {
    type, value: model.values[key] === undefined ? '' : model.values[key],
    on: { change: event => control(key)(type === 'number' ? Number(event.target.value) : event.target.value) }
  }), type === 'text' ? 'grow' : '');
  const note = text => el('p', { class: 'muted', text });

  const statusBarControls = model => [
    el('div', { class: 'row' },
      settingSelect(model, 'statusBarDensity', 'Status bar density', [['standard', 'Standard: names and countdowns'], ['compact', 'Compact: short labels'], ['summary', 'Summary: healthy sources collapse to dots']]),
      settingSelect(model, 'statusBarClickAction', 'Status bar click opens', [['dashboard', 'Dashboard'], ['overview', 'Usage overview']]),
      settingSelect(model, 'weekStartsOn', 'Week starts on', [['sunday', 'Sunday'], ['monday', 'Monday'], ['saturday', 'Saturday']])),
    settingToggle(model, 'statusBarCompactShowCredits', 'Show Codex credit balance in compact and summary status bar'),
    settingToggle(model, 'statusBarCompactShowExtraUsage', 'Show Claude extra usage in compact and summary status bar'),
    settingToggle(model, 'sidebarShowSourceTags', 'Show the local/imported tag next to each Fuel sidebar source')
  ];
  const sourceRow = source => el('div', { class: 'row' },
    toggle(source.enabled, source.label + ' enabled', value => post('setSource', { id: source.id, field: 'enabled', value })),
    toggle(source.statusBar, 'Show in status bar', value => post('setSource', { id: source.id, field: 'statusBar', value })),
    toggle(source.sidebar, 'Show in Fuel sidebar', value => post('setSource', { id: source.id, field: 'sidebar', value })),
    field('Label', el('input', { type: 'text', value: source.label, on: { change: e => post('setSource', { id: source.id, field: 'label', value: e.target.value }) } })),
    field('Short label', el('input', { type: 'text', value: source.shortLabel, on: { change: e => post('setSource', { id: source.id, field: 'shortLabel', value: e.target.value }) } })));
  const sourceControls = model => [
    ...model.sources.map(sourceRow),
    note('Antigravity pools are opt-in and share one Windows-native agy.exe CLI check when either pool is enabled.')
  ];
  const SNAPSHOT_STATE = { fresh: 'up to date', stale: 'old snapshot', none: 'no snapshot found' };
  const importedSourceControls = model => {
    const imported = model.importedSources;
    const discovered = model.discoveredSources;
    const machineInput = el('input', { type: 'text', placeholder: 'machine-label' });
    const providerSelect = select([['codex', 'Codex'], ['claude', 'Claude'], ['antigravity-gemini', 'Antigravity Gemini'], ['antigravity-claude-gpt', 'Antigravity Claude/GPT']], 'codex', () => {});
    const addError = el('div', { class: 'error', role: 'alert' });
    const addRow = el('div', { class: 'row' },
      field('Machine label', machineInput),
      field('Provider', providerSelect),
      button('Add imported source', () => {
        const machine = String(/** @type {HTMLInputElement} */ (machineInput).value || '').trim();
        const provider = /** @type {HTMLSelectElement} */ (providerSelect).value;
        if (!machine || machine === '.' || machine === '..' || machine.includes('/') || machine.includes('\\') || machine.length > 64 || /[\u0000-\u001f]/.test(machine)) {
          addError.textContent = 'Enter a valid machine label (letters, numbers, -, _).';
          return;
        }
        addError.textContent = '';
        post('addSource', { id: machine + '/' + provider });
      }, true));
    const list = imported.map(source => el('div', {},
      el('p', { class: 'muted', text: 'Imported source: ' + source.id + ' (' + SNAPSHOT_STATE[source.snapshot] + ')' }),
      sourceRow(source),
      el('div', { class: 'row' }, button('Remove ' + source.id, () => post('removeSource', { id: source.id }), true))));
    const found = discovered.map(source => el('div', { class: 'row' },
      el('span', { text: 'Found: ' + source.id + (source.stale ? ' (old snapshot)' : '') }),
      button('Add ' + source.id, () => post('addSource', { id: source.id }), true)));
    return [
      ...list,
      ...(found.length ? [...found, note('Found sources are not in your status bar or Fuel sidebar. Once you change anything under Local or Imported sources, the dashboard also shows only the sources you have added.')] : []),
      ...(list.length || found.length ? [] : [note('No imported sources yet. Set a Shared snapshot folder below to find other machines, or add one here in advance.')]),
      addRow,
      addError,
      note('Hiding, disabling or removing an imported source changes this display only. Snapshot files are never changed or deleted.')
    ];
  };
  const refreshControls = model => [
    settingInput(model, 'refreshIntervalMinutes', 'Refresh interval (minutes)', 'number'),
    note('2 minutes is a good choice for fresh readings. 1 minute is often rate limited by providers.')
  ];
  const refillControls = model => [
    settingToggle(model, 'refills.notifyFiveHour', 'Notify me when a 5-hour window refills'),
    settingToggle(model, 'refills.notifySevenDay', 'Notify me when the weekly window refills'),
    el('div', { class: 'row' },
      settingInput(model, 'refills.fiveHourMinimumUsedPercent', '5-hour: only if at least this % was used', 'number'),
      settingInput(model, 'refills.sevenDayMinimumUsedPercent', 'Weekly: only if at least this % was used', 'number'))
  ];
  const bonusControls = model => [
    note('Optional public announcements of extra or early quota resets. Source: QuotaResets (quotaresets.com). Nothing is requested while this is off.'),
    settingToggle(model, 'bonusFuel.enabled', 'Enable Bonus Fuel'),
    settingToggle(model, 'bonusFuel.notifications', 'Popup alerts for announcements and expiry reminders')
  ];
  const bonusDetailControls = model => {
    const followed = model.values['bonusFuel.providers'] || [];
    const save = control('bonusFuel.providers');
    const days = el('input', {
      type: 'text', value: (model.values['bonusFuel.expiryReminderDays'] || []).join(', '),
      on: { change: event => control('bonusFuel.expiryReminderDays')(
        event.target.value.split(',').map(part => part.trim()).filter(Boolean).map(Number)) }
    });
    return [
      el('p', { text: 'Follow announcements from' }),
      ...model.announcementProviders.map(provider => toggle(followed.includes(provider.id), provider.label, value =>
        save(value ? [...followed, provider.id] : followed.filter(id => id !== provider.id)))),
      note('With none selected, PromptFuel follows the providers that are on under Local sources.'),
      el('div', { class: 'row' },
        settingInput(model, 'bonusFuel.intervalMinutes', 'Check every (minutes, 15 or more)', 'number'),
        field('Remind me this many days before an offer expires', days)),
      note('Separate several days with commas. Leave it empty for no reminders.')
    ];
  };
  const foldControls = model => {
    const source = el('input', { type: 'text', placeholder: 'laptop' });
    const destination = el('input', { type: 'text', placeholder: 'desktop' });
    return [
      note('If several machines use the same accounts, count the history of one as part of another. Snapshot files and archives are not changed.'),
      ...model.folds.map(fold => el('div', { class: 'row' },
        el('span', { text: fold.source + ' counts as ' + fold.destination + (fold.active ? '' : ' (ignored: it conflicts with another entry or names this machine)') }),
        button('Stop counting ' + fold.source, () => post('setFold', { source: fold.source }), true))),
      el('div', { class: 'row' }, field('History of', source), field('Counts as', destination),
        button('Combine history', () => post('setFold', { source: source.value.trim(), destination: destination.value.trim() }), true)),
      note('A machine can be combined into another only once, a target cannot itself be combined, and this machine always keeps its own history.')
    ];
  };

  const opencodeControls = model => [
    note('Aggregate session consumption recorded by OpenCode, read-only from its local database. No credentials or conversation content are accessed, and OpenCode usage is never added to Claude, Codex, or Antigravity subscription totals.'),
    settingToggle(model, 'opencode.enabled', 'Show the OpenCode consumption dashboard tab')
  ];

  function meterControls(model) {
    const chosen = () => model.meters.filter(m => !m.extra && m.selected).map(m => m.id);
    return [
      settingToggle(model, 'showExtraUsage', 'Show the Extra usage meter'),
      ...model.meters.filter(m => !m.extra).map(meter => toggle(meter.selected, meter.label, value => {
        const next = chosen().filter(id => id !== meter.id);
        if (value) next.push(meter.id);
        control('visibleUsageMeters')(next);
      })),
      note('Showing a meter does not mean PromptFuel knows what the provider measures with it.')
    ];
  }

  const section = (title, ...children) => [el('h2', { text: title }), ...children.flat()];

  pages.settings = {
    render(model, rejected) {
      root.replaceChildren(
        el('h1', { text: 'PromptFuel Settings' }),
        note('Changes are saved to your user settings.'),
        rejected ? el('div', { class: 'banner', role: 'alert', text: 'That change was not saved because the value is not allowed. The page shows what is stored.' }) : '',
        model.overridden.length ? el('div', { class: 'banner', text: 'This workspace overrides: ' + model.overridden.join(', ') + '.' }) : '',
        ...section('Status bar and display', statusBarControls(model)),
        ...section('Local sources', sourceControls(model)),
        ...section('Imported sources', importedSourceControls(model)),
        ...section('Refresh', refreshControls(model)),
        ...section('Refill notifications', refillControls(model)),
        ...section('Bonus Fuel', bonusControls(model), bonusDetailControls(model)),
        ...section('OpenCode telemetry', opencodeControls(model)),
        ...section('Usage meters', meterControls(model)),
        ...section('Snapshots and environments',
          settingToggle(model, 'snapshot.enabled', 'Write snapshots (including the compact file for agents)'),
          el('div', { class: 'row' }, settingInput(model, 'snapshot.machineLabel', 'Machine label', 'text'), settingInput(model, 'snapshot.path', 'Shared snapshot folder', 'text')),
          el('div', { class: 'row' }, button('Generate Agent Instructions...', () => post('goto', { page: 'agent' })))),
        ...section('Combined machine history', foldControls(model)),
        ...section('Privacy',
          note('PromptFuel reads aggregate usage metadata only, stores no secrets and sends no telemetry.'),
          el('div', { class: 'row' }, button('Advanced settings (JSON)', () => post('openJsonSettings'), true)))
      );
    }
  };

  let step = 0;
  pages.onboarding = {
    render(model) {
      const steps = [
        ['Know how much fuel you have', [
          note('PromptFuel shows your remaining Claude and Codex allowance in the status bar. It runs locally, uses the sign-in your tools already have and sends no telemetry.'),
          ...sourceControls(model)]],
        ['Choose what you see', [...statusBarControls(model), ...refreshControls(model)]],
        ['Optional alerts', [...refillControls(model), ...section('Bonus Fuel', bonusControls(model))]]
      ];
      step = Math.min(step, steps.length - 1);
      const go = delta => () => { step += delta; pages.onboarding.render(model); };
      root.replaceChildren(
        note('Step ' + (step + 1) + ' of ' + steps.length),
        el('h1', { text: steps[step][0] }),
        ...steps[step][1],
        el('div', { class: 'row' },
          step > 0 ? button('Back', go(-1), true) : '',
          step < steps.length - 1 ? button('Next', go(1)) : button('Finish', () => post('openDashboard')),
          button('Skip setup', () => post('closeSetup'), true))
      );
    }
  };

  let copiedTimer;
  window.addEventListener('message', event => {
    const message = event.data || {};
    if (message.command === 'copied' && agent) {
      agent.copied.textContent = 'Copied to clipboard';
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => { agent.copied.textContent = ''; }, 2400);
      return;
    }
    const page = pages[message.page];
    if (!page) return;
    if (message.command === 'update' && page.update) page.update(message.model);
    else if (message.command === 'render') page.render(message.model, message.rejected === true);
  });
  post('ready');
})();
