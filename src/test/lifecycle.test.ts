import {
  config, watchers, registeredCommands, configurationListeners, modelState, dialogState,
  quickPickState, informationMessages, participantRequests, CancellationTokenSource,
  ChatRequestTurn, ChatResponseTurn, ChatResponseMarkdownPart,
} from './vscodeMock';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type * as vscode from 'vscode';
import { activate, deactivate } from '../extension';
import { ChatPanel } from '../chat/ChatPanel';
import { PENDING_SESSION_KEY } from '../chat/LegacyPublicationRecovery';
import { PendingExports } from '../chat/PendingExports';
import { ChatHandler } from '../chat/ChatHandler';
import { readVaultIdentity } from '../context/VaultIdentity';
import { ContextManager } from '../context/ContextManager';
import { CollectionRegistry } from '../context/CollectionRegistry';
import { DurablePublicationQueue } from '../chat/DurablePublicationQueue';
import { pilotVaults } from './fixtures/decisionVaults';
import type { ChatSession } from '../types';

function memento(): vscode.Memento {
  const state = new Map<string, unknown>();
  return {
    keys: () => [...state.keys()],
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
  } as vscode.Memento;
}

function context(): vscode.ExtensionContext {
  return {
    workspaceState: memento(), globalState: memento(), subscriptions: [],
    languageModelAccessInformation: { canSendRequest: () => false }, secrets: { get: async () => undefined },
  } as unknown as vscode.ExtensionContext;
}

function conversation(id: string): ChatSession {
  const timestamp = new Date(0).toISOString();
  return { id, username: 'alice', startedAt: timestamp, messages: [
    { role: 'user', content: 'decision', timestamp },
    { role: 'assistant', content: 'answer', timestamp },
  ] };
}

function close(extension: vscode.ExtensionContext) {
  ChatPanel.currentPanel = undefined;
  deactivate();
  extension.subscriptions.forEach(disposable => disposable.dispose());
}

test('activation never selects models and clearing the folder disposes its watchers', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'context-lifecycle-'));
  await writeFile(path.join(dir, 'a.md'), '---\ntopic: Auth\n---\n## Summary\nUse JWT');
  const previous = config.syncFolder;
  config.syncFolder = dir;
  const extension = context();
  try {
    modelState.calls = 0;
    activate(extension);
    await registeredCommands.get('contextSync.syncNow')!();
    assert.equal(modelState.calls, 0);
    assert.match(informationMessages[informationMessages.length - 1] ?? '', /1 context files indexed locally/);
    config.syncFolder = '';
    configurationListeners.forEach(fn => fn({ affectsConfiguration: key => key === 'contextSync.syncFolder' }));
    await registeredCommands.get('contextSync.syncNow')!();
    assert.match(informationMessages[informationMessages.length - 1] ?? '', /0 context files indexed locally/);
    assert.ok(watchers.every(watcher => watcher.disposed));
  } finally {
    close(extension);
    config.syncFolder = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy recovery opens a review at the original vault without publishing or acknowledging', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'context-recovery-'));
  const previous = config.syncFolder;
  config.syncFolder = dir;
  const extension = context();
  const pending = new PendingExports(extension.workspaceState);
  const session = conversation('alice_test');
  await pending.put(session, dir);
  const open = ChatPanel.createOrShow;
  const reviews: { folder: string; jobId: string }[] = [];
  ChatPanel.createOrShow = () => {
    ChatPanel.currentPanel = {
      reviewConversation: async (_session: unknown, vault: { folderPath: string }, _approve: unknown, jobId: string) => {
        reviews.push({ folder: vault.folderPath, jobId });
      },
    } as unknown as ChatPanel;
  };
  try {
    activate(extension);
    quickPickState.select = items => items[0];
    await registeredCommands.get('contextSync.recoverPending')!();
    await registeredCommands.get('contextSync.recoverPending')!();
    assert.equal(reviews.length, 2);
    assert.equal(reviews[0].folder, dir);
    assert.match(reviews[0].jobId, /^legacy-[a-f0-9]{48}$/);
    assert.deepEqual(reviews[0], reviews[1]);
    assert.equal(new PendingExports(extension.workspaceState).list().length, 1);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    ChatPanel.createOrShow = open;
    quickPickState.select = undefined;
    close(extension);
    config.syncFolder = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('global legacy recovery waits for an explicit vault choice and preserves the local review', async () => {
  const extension = context();
  const legacy = conversation('alice_legacy');
  await extension.globalState.update(PENDING_SESSION_KEY, legacy);
  try {
    activate(extension);
    quickPickState.select = items => items[0];
    dialogState.paths = undefined;
    await registeredCommands.get('contextSync.recoverPending')!();
    assert.deepEqual(extension.globalState.get(PENDING_SESSION_KEY), legacy);
    dialogState.paths = [{ fsPath: path.join(os.tmpdir(), 'chosen-original-vault') }];
    await registeredCommands.get('contextSync.recoverPending')!();
    assert.equal(extension.globalState.get(PENDING_SESSION_KEY), undefined);
    assert.equal(new PendingExports(extension.workspaceState).list()[0].destination, dialogState.paths[0].fsPath);
  } finally {
    dialogState.paths = undefined;
    quickPickState.select = undefined;
    close(extension);
  }
});

test('chat participant replays only complete exchanges from the current vault scope', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'context-participant-'));
  const firstVault = path.join(root, 'a');
  const secondVault = path.join(root, 'b');
  await Promise.all([mkdir(firstVault), mkdir(secondVault)]);
  await writeFile(path.join(firstVault, 'a.md'), '---\ntopic: Deployment\n---\n## Summary\nDeployment uses blue release');
  await writeFile(path.join(secondVault, 'b.md'), '---\ntopic: Deployment\n---\n## Summary\nDeployment uses green release');
  const previous = config.syncFolder;
  config.syncFolder = firstVault;
  const extension = context();
  const sent: string[] = [];
  modelState.models = [{
    id: 'mock', maxInputTokens: 12000, countTokens: async () => 5,
    sendRequest: async (messages: unknown) => {
      sent.push(JSON.stringify(messages));
      return { text: ['reply'] };
    },
  }];
  try {
    activate(extension);
    await registeredCommands.get('contextSync.syncNow')!();
    const request = participantRequests.get('contextsync.assistant')!;
    const token = new CancellationTokenSource().token;
    const stream = { markdown: () => undefined, reference: () => undefined };
    const result = await request({ prompt: 'Deployment' }, { history: [] }, stream, token) as vscode.ChatResult;
    assert.match(sent[0], /blue release/);
    const history = [
      new ChatRequestTurn('Old blue question'),
      new ChatResponseTurn([new ChatResponseMarkdownPart('Old blue answer')], result),
    ];
    await request({ prompt: 'Deployment again' }, { history }, stream, token);
    assert.match(sent[1], /Old blue answer/);
    config.syncFolder = secondVault;
    configurationListeners.forEach(fn => fn({ affectsConfiguration: key => key === 'contextSync.syncFolder' }));
    await registeredCommands.get('contextSync.syncNow')!();
    await request({ prompt: 'Deployment again' }, { history }, stream, token);
    assert.match(sent[2], /green release/);
    assert.doesNotMatch(sent[2], /Old blue|blue release/);
  } finally {
    modelState.models = [];
    close(extension);
    config.syncFolder = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('participant cites a published replacement and drops citations with the context block', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'context-replacement-'));
  const previous = config.syncFolder;
  config.syncFolder = dir;
  const extension = context();
  const queue = new DurablePublicationQueue(extension.workspaceState);
  const registry = new CollectionRegistry();
  const [original, replacement] = pilotVaults[0].files;
  const model = {
    id: 'mock', maxInputTokens: 12000, countTokens: async (turn: { content: string }) => Buffer.byteLength(turn.content),
    sendRequest: async (messages: unknown) => {
      prompts.push(JSON.stringify(messages));
      return { text: ['reply'] };
    },
  };
  const prompts: string[] = [];
  const references: string[] = [];
  const stream = { markdown: () => undefined, reference: (uri: vscode.Uri) => references.push(path.basename(uri.fsPath)) };
  const publish = async (file: typeof original, id: string) => queue.enqueue({
    jobId: id, note: { collectionId: 'legacy', noteId: id },
    destination: { collectionId: 'legacy', vaultPath: dir, filename: file.filename },
    approvedMarkdown: file.markdown.replace('"collectionId":"repo-a"', '"collectionId":"legacy"'),
    approvedAt: new Date(0).toISOString(),
    vaultIdentity: (await readVaultIdentity(dir)).identity,
  });
  modelState.models = [model];
  try {
    assert.equal((await publish(original, 'deployment-v1')).state.status, 'published');
    activate(extension);
    await registeredCommands.get('contextSync.syncNow')!();
    const request = participantRequests.get('contextsync.assistant')!;
    const token = new CancellationTokenSource().token;
    const oldReply = await request({ prompt: 'Storefront deployment' }, { history: [] }, stream, token) as vscode.ChatResult;
    assert.deepEqual(references.splice(0), [original.filename]);

    assert.equal((await publish(replacement, 'deployment-v2')).state.status, 'published');
    await registeredCommands.get('contextSync.syncNow')!();
    const history = [
      new ChatRequestTurn('Storefront deployment'),
      new ChatResponseTurn([new ChatResponseMarkdownPart('Deploy at midnight.')], oldReply),
    ];
    await request({ prompt: 'Storefront deployment' }, { history }, stream, token);
    assert.match(prompts[1], /Tuesdays/);
    assert.doesNotMatch(prompts[1], /midnight/);
    assert.deepEqual(references.splice(0), [replacement.filename]);

    model.maxInputTokens = 120;
    await request({ prompt: 'Storefront deployment' }, { history: [] }, stream, token);
    assert.doesNotMatch(prompts[2], /Tuesdays/);
    assert.deepEqual(references, []);

    const panelHandler = new ChatHandler(new ContextManager(), extension.secrets, registry);
    const scope = await registry.resolveScope();
    const chat = conversation('panel-replacement');
    chat.selectedModel = model.id;
    chat.messages = [{ ...chat.messages[0], content: 'Storefront deployment' }];
    const chatToken = token as unknown as vscode.CancellationToken;
    const pruned = await panelHandler.sendMessage(chat, chatToken, scope.signature);
    assert.deepEqual(pruned.sources, []);
    model.maxInputTokens = 12000;
    const full = await panelHandler.sendMessage(chat, chatToken, scope.signature);
    assert.deepEqual(full.sources.map(source => [source.filename, source.kind]), [[replacement.filename, 'reviewed']]);
    assert.match(prompts[4], /Tuesdays/);
    assert.doesNotMatch(prompts[4], /midnight/);
  } finally {
    registry.dispose();
    modelState.models = [];
    close(extension);
    config.syncFolder = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('incomplete legacy recovery entries allow confirmed discard without choosing a vault', async () => {
  const extension = context();
  const session = conversation('incomplete_global');
  session.messages.pop();
  await extension.globalState.update(PENDING_SESSION_KEY, session);
  await new PendingExports(extension.workspaceState).put({ ...session, id: 'incomplete_workspace' }, '');
  const selectors: unknown[][] = [];
  quickPickState.select = items => {
    selectors.push([...items]);
    return items[0];
  };
  try {
    activate(extension);
    const recover = registeredCommands.get('contextSync.recoverPending')!;
    await recover();
    assert.equal(new PendingExports(extension.workspaceState).list().length, 1);
    assert.deepEqual(selectors[1], ['Discard conversation']);
    dialogState.warningAction = 'Discard';
    await recover();
    await recover();
    assert.equal(new PendingExports(extension.workspaceState).list().length, 0);
    assert.equal(extension.globalState.get(PENDING_SESSION_KEY), undefined);
  } finally {
    dialogState.warningAction = undefined;
    quickPickState.select = undefined;
    close(extension);
  }
});

test('approved publications stay available when legacy workspace recovery is corrupt', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'context-corrupt-legacy-'));
  const extension = context();
  Object.defineProperty(extension, 'storageUri', { value: { scheme: 'file', fsPath: dir } });
  const legacy = path.join(dir, 'legacy-recovery.json');
  await writeFile(legacy, '{');
  const queue = new DurablePublicationQueue(extension.workspaceState, path.join(dir, 'publications'));
  const vault = path.join(dir, 'vault');
  await mkdir(vault);
  await writeFile(path.join(vault, 'note.md'), 'Existing note');
  const result = await queue.enqueue({
    jobId: 'audit', note: { collectionId: 'legacy', noteId: 'audit' },
    destination: { collectionId: 'legacy', vaultPath: vault, filename: 'note.md' },
    approvedAt: new Date().toISOString(), approvedMarkdown: 'Approved locally',
    vaultIdentity: (await readVaultIdentity(vault)).identity,
  });
  assert.equal(result.state.status, 'conflict');
  let visible: string[] = [];
  quickPickState.select = items => { visible = items.map(item => item.label); return undefined; };
  try {
    activate(extension);
    await registeredCommands.get('contextSync.recoverPending')!();
    assert.deepEqual(visible, ['conflict: note.md']);
  } finally {
    quickPickState.select = undefined;
    close(extension);
    await rm(dir, { recursive: true, force: true });
  }
});
