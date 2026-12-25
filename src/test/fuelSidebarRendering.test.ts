import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Rendering contract for the Fuel sidebar webview, in the source-reading style of
 * dashboardPublish.test.ts. The model producing 'Extra' is covered in fuelSidebarModel.test.ts;
 * these checks pin the transport and rendering statements that turned the A3 model change into a
 * no-op for the live meter: the webview must render window.label (the shortened value) and must
 * keep window.fullLabel in the row hover, and the Settings action must be wired through the
 * validated message channel to the existing graphical settings command.
 */
describe('fuel sidebar rendering contract', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'fuelSidebar.js'), 'utf8');
  const viewSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'sidebar', 'fuelSidebarView.ts'), 'utf8');

  it('renders the model window label, so the shortened Extra row reaches the screen', () => {
    assert.ok(
      js.includes('label.textContent = window.label'),
      'the row label must be rendered from the posted model window.label'
    );
  });

  it('keeps the full label on hover when a row label was shortened', () => {
    assert.ok(
      js.includes('window.fullLabel'),
      'the row title must include window.fullLabel so Extra usage stays discoverable on hover'
    );
  });

  it('wires the Settings footer action through the validated message channel', () => {
    assert.ok(js.includes("getElementById('fuelSettingsBtn')"), 'the Settings button is wired');
    const buttonBlock = js.slice(
      js.indexOf("getElementById('fuelSettingsBtn')"),
      js.indexOf("getElementById('fuelSettingsBtn')") + 200
    );
    assert.ok(buttonBlock.includes("{ command: 'openSettings' }"), 'the button posts the allowlisted openSettings command');
    assert.ok(viewSource.includes('fuelSettingsBtn'), 'the sidebar HTML declares the Settings button');
    assert.ok(viewSource.includes('aria-label="Open PromptFuel settings"'), 'the button carries an accessible name');
    assert.ok(
      viewSource.includes("vscode.commands.executeCommand('promptFuel.openSettings')"),
      'the host routes openSettings to the existing graphical settings page'
    );
  });

  it('replaces the update footer with a concise failure notice without adding an error row above meters', () => {
    assert.ok(!js.includes("el('div', 'fuel-error')"), 'no separate error row is added above quota meters');
    assert.ok(js.includes('fuel-updated-error'), 'failure notice reuses the footer slot');
    assert.ok(js.includes('conciseErrorLabel(source.error)'), 'footer uses a concise failure label');
    assert.ok(js.includes('Last updated '), 'tooltip retains both failure detail and last successful observation time');
  });
});
