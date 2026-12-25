// Webview script for the Fuel sidebar. Renders only from the posted model; builds the DOM with
// createElement/textContent so no provider value is ever parsed as HTML. Expansion state is
// persisted with vscode.getState/setState, which survives the webview being hidden and VS Code reloads.

(function () {
  var vscode = acquireVsCodeApi();
  var saved = vscode.getState();
  var collapsed = {};
  if (saved && Array.isArray(saved.collapsed)) {
    saved.collapsed.forEach(function (id) {
      if (typeof id === 'string' && id.length <= 200) collapsed[id] = true;
    });
  }
  var lastModel = null;
  var root = document.getElementById('fuelSidebar');

  function saveState() {
    vscode.setState({ collapsed: Object.keys(collapsed) });
  }

  function isCollapsed(id) {
    return collapsed[id] === true;
  }

  function toggle(id) {
    if (isCollapsed(id)) {
      delete collapsed[id];
    } else {
      collapsed[id] = true;
    }
    saveState();
    if (lastModel) render(lastModel);
  }

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || message.command !== 'fuelSidebarModel' || !message.model) return;
    lastModel = message.model;
    render(lastModel);
  });

  document.getElementById('fuelRefreshBtn').addEventListener('click', function () {
    vscode.postMessage({ command: 'refresh' });
  });
  document.getElementById('fuelDashboardBtn').addEventListener('click', function () {
    vscode.postMessage({ command: 'openDashboard' });
  });
  document.getElementById('fuelSettingsBtn').addEventListener('click', function () {
    vscode.postMessage({ command: 'openSettings' });
  });

  function el(tag, className) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    return node;
  }

  function render(model) {
    root.textContent = '';
    var sources = model.sources || [];
    var showSourceTags = model.showSourceTags !== false;
    if (!sources.length) {
      var empty = el('div', 'fuel-empty');
      empty.textContent = 'No sources are enabled or reporting yet.';
      root.appendChild(empty);
      return;
    }
    sources.forEach(function (source) {
      root.appendChild(renderSource(source, showSourceTags));
    });
  }

  function renderSource(source, showSourceTags) {
    var collapsedNow = isCollapsed(source.id);
    var group = el('section', 'fuel-group' + (collapsedNow ? ' collapsed' : ''));

    var header = el('button', 'fuel-group-header');
    header.type = 'button';
    header.setAttribute('aria-expanded', collapsedNow ? 'false' : 'true');
    var chevron = el('span', 'fuel-chevron');
    chevron.textContent = collapsedNow ? '\u25B8' : '\u25BE';
    var name = el('span', 'fuel-source-name');
    name.textContent = source.label;
    var badge = el('span', 'fuel-summary');
    badge.textContent = summaryText(source);
    if (source.summaryLevel) {
      badge.classList.add('fuel-level-' + source.summaryLevel);
    }
    header.appendChild(chevron);
    header.appendChild(name);
    if (showSourceTags) {
      var kind = el('span', 'fuel-source-kind');
      kind.textContent = source.kind === 'remote' ? 'imported' : 'local';
      header.appendChild(kind);
    }
    header.appendChild(badge);
    header.addEventListener('click', function () {
      toggle(source.id);
    });

    var body = el('div', 'fuel-group-body');
    if (!collapsedNow) {
      if (!source.available && !source.error) {
        var unavailable = el('div', 'fuel-unavailable');
        unavailable.textContent = 'No quota values reported';
        body.appendChild(unavailable);
      }
      source.windows.forEach(function (window) {
        body.appendChild(renderWindow(window));
      });
      if (source.credits) {
        body.appendChild(renderCredits(source.credits));
      }
      if (source.error || source.lastUpdatedIso) {
        var updated = el('div', source.error ? 'fuel-updated fuel-updated-error' : 'fuel-updated');
        if (source.error) {
          updated.textContent = conciseErrorLabel(source.error)
            + (source.lastUpdatedIso ? ' \u00B7 ' + ageText(source.lastUpdatedIso) + (source.stale ? ' ~' : '') : '');
          var footerTitle = [source.error];
          if (source.lastUpdatedIso) {
            footerTitle.push('Last updated ' + new Date(source.lastUpdatedIso).toLocaleString());
          }
          updated.title = footerTitle.join('\n');
        } else {
          updated.textContent = 'Updated ' + ageText(source.lastUpdatedIso) + (source.stale ? ' ~' : '');
          updated.title = new Date(source.lastUpdatedIso).toLocaleString();
        }
        body.appendChild(updated);
      }
    }

    group.appendChild(header);
    group.appendChild(body);
    return group;
  }

  function summaryText(source) {
    if (!source.available) {
      return 'unavailable';
    }
    if (source.summaryRemainingPercent === undefined || source.summaryRemainingPercent === null) {
      return '';
    }
    return Math.round(source.summaryRemainingPercent) + '%' + (source.stale ? ' ~' : '');
  }

  function renderWindow(window) {
    var row = el('div', 'fuel-window');
    if (window.stale) {
      row.classList.add('fuel-window-stale');
    }
    var label = el('span', 'fuel-window-label');
    label.textContent = window.label + (window.stale ? ' ~' : '');
    var bar = el('div', 'fuel-bar');
    var fill = el('div', 'fuel-bar-fill');
    if (window.missing) {
      bar.classList.add('fuel-bar-missing');
    } else {
      var remaining = Math.max(0, Math.min(100, Number(window.remainingPercent)));
      fill.style.width = remaining + '%';
      if (window.level) {
        fill.classList.add('fuel-level-' + window.level);
      }
    }
    bar.appendChild(fill);
    var value = el('span', 'fuel-window-value');
    value.textContent = window.missing ? '\u2014' : Math.round(Number(window.remainingPercent)) + '%';
    var reset = el('span', 'fuel-window-reset');
    reset.textContent = window.missing || !window.resetLabel ? '' : window.resetLabel;
    row.appendChild(label);
    row.appendChild(bar);
    row.appendChild(value);
    row.appendChild(reset);
    var titleParts = [];
    if (window.fullLabel) {
      titleParts.push(window.fullLabel);
    }
    if (!window.missing && window.resetIso) {
      titleParts.push('Resets ' + new Date(window.resetIso).toLocaleString());
    }
    if (window.healthDetail) {
      titleParts.push(window.healthDetail);
    }
    if (titleParts.length) {
      row.title = titleParts.join('\n');
    }
    return row;
  }

  function renderCredits(credits) {
    var row = el('div', 'fuel-window fuel-credits');
    if (credits.stale) {
      row.classList.add('fuel-window-stale');
    }
    var label = el('span', 'fuel-window-label');
    label.textContent = 'Credits' + (credits.stale ? ' ~' : '');
    var value = el('span', 'fuel-window-value');
    value.textContent = (credits.stale ? '~' : '') + formatBalance(credits.balance) + 'cr';
    row.appendChild(label);
    var spacer = el('span', 'fuel-bar');
    spacer.classList.add('fuel-bar-empty');
    row.appendChild(spacer);
    row.appendChild(value);
    var detail = el('span', 'fuel-window-reset');
    detail.textContent = credits.stale ? 'stale balance' : '';
    row.appendChild(detail);
    if (credits.observedAtIso) {
      row.title = 'Observed ' + new Date(credits.observedAtIso).toLocaleString();
    }
    return row;
  }

  function formatBalance(balance) {
    var rounded = Math.floor(Number(balance));
    if (!Number.isFinite(rounded) || rounded < 0) return '0';
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function conciseErrorLabel(error) {
    var text = String(error || '');
    if (/timed?\s*out/i.test(text)) return 'Refresh timed out';
    if (/sign-?in|auth/i.test(text)) return 'Sign-in required';
    if (/backoff|rate.?limit|429/i.test(text)) return 'Refresh paused';
    return 'Refresh failed';
  }

  function ageText(iso) {
    var at = Date.parse(iso);
    if (!Number.isFinite(at)) return 'unknown';
    var minutes = Math.round((Date.now() - at) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    var hours = Math.round(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.round(hours / 24) + 'd ago';
  }
})();
