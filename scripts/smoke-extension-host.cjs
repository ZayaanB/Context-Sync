const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { rename } = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

async function run() {
  const extension = vscode.extensions.getExtension('ZayaanBhanwadia.context-sync');
  assert.ok(extension, 'The packaged extension must be installed');
  await extension.activate();
  assert.ok(extension.isActive);
  assert.ok(extension.packageJSON.contributes.chatParticipants.some(participant => participant.id === 'contextsync.assistant'));

  const commands = await vscode.commands.getCommands();
  for (const command of ['openChat', 'syncNow', 'decisionHistory', 'recoverPending']) {
    assert.ok(commands.includes(`contextSync.${command}`), command);
  }
  const vault = vscode.workspace.getConfiguration('contextSync').get('syncFolder');
  assert.ok(path.isAbsolute(vault));
  assert.equal(path.dirname(extension.extensionPath), path.join(path.dirname(vault), 'extensions'));
  const scan = () => vscode.commands.executeCommand('contextSync.syncNow');
  const initial = await scan();
  assert.equal(initial.indexed, 1);
  assert.equal(initial.vaults[0].status, 'ready');
  assert.ok(initial.vaults[0].lastSuccessfulScanAt);

  const unavailable = `${vault}-offline`;
  await rename(vault, unavailable);
  try {
    const missing = await scan();
    assert.equal(missing.indexed, 0);
    assert.equal(missing.vaults[0].status, 'unavailable');
    assert.equal(missing.vaults[0].lastSuccessfulScanAt, initial.vaults[0].lastSuccessfulScanAt);
  } finally {
    await rename(unavailable, vault);
  }
  assert.equal((await scan()).indexed, 1);

  await vscode.commands.executeCommand('contextSync.openChat');
  const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs);
  let panel;
  for (let attempt = 0; attempt < 50; attempt++) {
    panel = tabs().find(tab => tab.label === 'ContextSync Chat' && tab.input instanceof vscode.TabInputWebview);
    if (panel) break;
    await delay(100);
  }
  assert.ok(panel, `Opening the packaged chat creates a webview tab. Observed: ${tabs().map(tab => tab.label).join(', ')}`);
  await vscode.window.tabGroups.close(panel);
  console.log(`Packaged Context Sync ${extension.packageJSON.version} smoke test passed in VS Code ${vscode.version}.`);
}

module.exports = { run };
