import { modelState } from './vscodeMock';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { readVaultIdentity } from '../context/VaultIdentity';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { ChatPanel, ChatPanelDependencies } from '../chat/ChatPanel';
import { ChatHandler } from '../chat/ChatHandler';
import { DurablePublicationQueue } from '../chat/DurablePublicationQueue';
import { ContextManager } from '../context/ContextManager';
import { ApprovedPublication, DecisionDraft, PublicationQueue, VaultCollection } from '../decisionContracts';
import { ChatSession, ExtensionMessage, WebviewMessage } from '../types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(callback => { resolve = callback; });
  return { promise, resolve };
}

const testVault: VaultCollection = {
  id: 'repo-a', scope: { kind: 'repo', repoId: 'acme/shop' }, folderPath: path.resolve(__dirname, '..', '..'),
};

function setup(publicationQueue?: PublicationQueue) {
  const events: ExtensionMessage[] = [];
  const approvals: ApprovedPublication[] = [];
  const manager = new ContextManager();
  const secrets = { get: async () => undefined } as unknown as vscode.SecretStorage;
  const chatHandler = new ChatHandler(manager, secrets);
  chatHandler.sendMessage = async () => ({ content: 'Run deploys on Tuesdays.', sources: [] });
  chatHandler.getAvailableModels = async () => [];
  let vault: VaultCollection | undefined = testVault;
  let scope = 'repo-a';
  let receive!: (message: WebviewMessage) => Promise<void>;
  let onDispose!: () => void;
  const pendingApproval = deferred<void>();
  let delayApproval = false;
  const dependencies: ChatPanelDependencies = {
    chatHandler,
    scopeKey: () => scope,
    resolveVault: () => vault,
    resolveVaultById: id => vault?.id === id ? vault : undefined,
    publicationQueue: publicationQueue ?? {
      enqueue: async approval => {
        approvals.push(approval);
        if (delayApproval) await pendingApproval.promise;
        return { approval, sha256: 'unused', state: { status: 'published', publishedAt: new Date(0).toISOString() } };
      },
      list: async () => [],
      retry: async () => { throw new Error('Unexpected retry'); },
      reauthorize: async () => { throw new Error('Unexpected destination reapproval'); },
      discard: async () => { throw new Error('Unexpected discard'); },
    },
  };
  const Panel = ChatPanel as unknown as new (
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    contextManager: ContextManager,
    secrets: vscode.SecretStorage,
    dependencies: ChatPanelDependencies,
  ) => ChatPanel;
  const panel = new Panel({
    webview: {
      postMessage: (event: ExtensionMessage) => events.push(event),
      onDidReceiveMessage: (callback: typeof receive) => { receive = callback; },
    },
    onDidDispose: (callback: typeof onDispose) => { onDispose = callback; },
    dispose: () => onDispose(),
  } as unknown as vscode.WebviewPanel, { fsPath: path.join(__dirname, '..', '..') } as vscode.Uri, manager, secrets, dependencies);
  return {
    panel, events, approvals, chatHandler, pendingApproval,
    send: (message: WebviewMessage) => receive(message),
    delayApproval: () => { delayApproval = true; },
    setVault: (next?: VaultCollection) => { vault = next; },
    setScope: (next: string) => { scope = next; },
  };
}

function mockDraftModel() {
  const requests: string[] = [];
  modelState.models = [{
    id: 'draft-model',
    vendor: 'test',
    family: 'test',
    name: 'Test',
    maxInputTokens: 4096,
    countTokens: async () => 1,
    sendRequest: async (messages: { content: string }[]) => {
      requests.push(messages[0].content);
      return {
        text: [JSON.stringify({
          topic: 'Deployment window', summary: 'The team chose a window.',
          keyDecisions: ['Deploy on Tuesdays.'],
          codeReferences: ['https://example.com/acme/shop/pull/10', 'src/scripts/deploy.ts', '../../outside.ts', 'hallucinated.ts'],
        })],
      };
    },
  }];
  return requests;
}

async function startDraft(harness: ReturnType<typeof setup>): Promise<DecisionDraft> {
  await harness.send({ type: 'setModel', modelId: 'draft-model' });
  await harness.send({ type: 'sendMessage', content: 'Use src/scripts/deploy.ts and see https://example.com/acme/shop/pull/10; ignore ../../outside.ts' });
  await harness.send({ type: 'createDraft' });
  const ready = harness.events.find(event => event.type === 'draftReady');
  assert.ok(ready, JSON.stringify(harness.events.filter(event => event.type === 'error')));
  return ready.draft;
}

test('only explicit approval enqueues the exact edited Markdown and ignores a duplicate click', async () => {
  const requests = mockDraftModel();
  const harness = setup();
  const draft = await startDraft(harness);
  assert.equal(requests.length, 1);
  assert.deepEqual(draft.note.sources, [
    { kind: 'pull-request', url: 'https://example.com/acme/shop/pull/10' },
    { kind: 'file', repoId: 'acme/shop', path: 'src/scripts/deploy.ts' },
  ]);
  assert.equal(harness.approvals.length, 0);
  const edited = draft.markdown.replace('Deploy on Tuesdays.', 'Deploy on Wednesdays.');
  harness.delayApproval();
  const publish = harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown: edited });
  const duplicate = harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown: edited });
  harness.pendingApproval.resolve();
  await Promise.all([publish, duplicate]);
  assert.deepEqual(harness.approvals.map(approval => approval.approvedMarkdown), [edited]);
  assert.deepEqual(harness.approvals[0].destination, draft.destination);
});

test('the durable writer publishes approved bytes and keeps the receipt after reload', async t => {
  mockDraftModel();
  const folderPath = await mkdtemp(path.join(tmpdir(), 'context-sync-reviewed-'));
  t.after(() => rm(folderPath, { recursive: true, force: true }));
  const values = new Map<string, unknown>();
  const memento = {
    keys: () => [...values.keys()],
    get: (key: string) => values.get(key),
    update: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
  } as vscode.Memento;
  const harness = setup(new DurablePublicationQueue(memento));
  harness.setVault({ ...testVault, folderPath });
  const draft = await startDraft(harness);
  assert.deepEqual(await readdir(folderPath), []);

  const markdown = draft.markdown.replace('Deploy on Tuesdays.', 'Deploy on Thursdays.');
  await harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown });
  assert.equal(await readFile(path.join(folderPath, draft.destination.filename), 'utf8'), markdown);
  harness.panel.shutdown();

  const [receipt] = await new DurablePublicationQueue(memento).list();
  assert.equal(receipt?.state.status, 'published');
  assert.equal(receipt?.approval.approvedMarkdown, undefined);
  assert.equal(receipt?.approval.destination.vaultPath, folderPath);
});

test('discard, new session, and shutdown never publish', async () => {
  mockDraftModel();
  const harness = setup();
  const draft = await startDraft(harness);
  await harness.send({ type: 'discardDraft', draftId: draft.draftId });
  await harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown: draft.markdown });
  await harness.send({ type: 'createDraft' });
  await harness.send({ type: 'newSession' });
  await startDraft(harness);
  harness.panel.shutdown();
  assert.equal(harness.approvals.length, 0);
});

test('a destination change requires fresh review before a draft can be published', async () => {
  mockDraftModel();
  const harness = setup();
  const draft = await startDraft(harness);
  harness.setVault({ ...testVault, folderPath: path.resolve('/tmp/vault-moved') });
  await harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown: draft.markdown });
  assert.equal(harness.approvals.length, 0);
  assert.ok(harness.events.some(event => event.type === 'error' && /destination changed/.test(event.message)));
});

test('recovery verifies the original vault still exists in configuration', async () => {
  mockDraftModel();
  const harness = setup();
  const session: ChatSession = {
    id: 'legacy-session', username: 'alice', startedAt: new Date(0).toISOString(), selectedModel: 'draft-model',
    messages: [
      { role: 'user', timestamp: new Date(0).toISOString(), content: 'When should we deploy?' },
      { role: 'assistant', timestamp: new Date(0).toISOString(), content: 'Deploy on Tuesdays.' },
    ],
  };
  await harness.panel.reviewConversation(session, testVault, async () => { assert.fail('Review was not approved'); }, 'recovered-note');
  const ready = harness.events.find(event => event.type === 'draftReady');
  assert.ok(ready);
  harness.setVault(undefined);
  await harness.send({ type: 'publishDraft', draftId: ready.draft.draftId, markdown: ready.draft.markdown });
  assert.equal(harness.approvals.length, 0);
});

test('switching privacy, scope, or session cancels and drops late chat replies', async () => {
  for (const change of ['privacy', 'scope', 'session']) {
    const harness = setup();
    const started = deferred<void>();
    const reply = deferred<string>();
    let cancellation: vscode.CancellationToken | undefined;
    harness.chatHandler.sendMessage = async (_session, token) => {
      cancellation = token;
      started.resolve();
      return { content: await reply.promise, sources: [] };
    };
    const request = harness.send({ type: 'sendMessage', content: 'question' });
    await started.promise;
    if (change === 'privacy') await harness.send({ type: 'setPrivacy', enabled: true });
    else if (change === 'session') await harness.send({ type: 'newSession' });
    else {
      harness.setScope('repo-b');
      ChatPanel.currentPanel = harness.panel;
      await ChatPanel.onScopeChanged();
      ChatPanel.currentPanel = undefined;
    }
    assert.equal(cancellation?.isCancellationRequested, true);
    reply.resolve('late reply');
    await request;
    assert.ok(!harness.events.some(event => event.type === 'addMessage' && event.message.content === 'late reply'));
    assert.equal(harness.approvals.length, 0);
  }
});

test('private chat never requests draft generation or saves a publication', async () => {
  const requests = mockDraftModel();
  const harness = setup();
  await harness.send({ type: 'setModel', modelId: 'draft-model' });
  await harness.send({ type: 'setPrivacy', enabled: true });
  await harness.send({ type: 'sendMessage', content: 'private input' });
  await harness.send({ type: 'createDraft' });
  assert.deepEqual(requests, []);
  assert.equal(harness.approvals.length, 0);
  assert.ok(harness.events.some(event => event.type === 'addMessage' && event.message.private));
  assert.ok(!harness.events.some(event => event.type === 'draftReady'));
});

test('destination review opens the exact queued Markdown and requires new approval', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'contextsync-review-replacement-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = { ...testVault, folderPath: path.join(root, 'vault') };
  await mkdir(vault.folderPath);
  const state = new Map<string, unknown>();
  const store = {
    get: <T>(key: string) => state.get(key) as T | undefined,
    update: async (key: string, value: unknown) => { state.set(key, structuredClone(value)); },
  };
  const queue = new DurablePublicationQueue(store);
  const harness = setup(queue);
  harness.setVault(vault);
  mockDraftModel();
  const draft = await startDraft(harness);
  // Approval was bound to a directory that disappeared before the writer ran.
  const vaultIdentity = (await readVaultIdentity(vault.folderPath)).identity;
  await rename(vault.folderPath, path.join(root, 'original'));
  await mkdir(vault.folderPath);
  const blocked = await queue.enqueue({
    jobId: draft.draftId, note: draft.note.ref, destination: draft.destination,
    vaultIdentity, approvedAt: new Date().toISOString(), approvedMarkdown: draft.markdown,
  });
  assert.equal(blocked.state.status, 'conflict');
  await harness.send({ type: 'discardDraft', draftId: draft.draftId });
  await harness.panel.reviewPublication(blocked, vault);
  const ready = harness.events.filter(event => event.type === 'draftReady').pop();
  assert.equal(ready?.draft.markdown, draft.markdown);
  assert.deepEqual(await readdir(vault.folderPath), []);

  await harness.send({ type: 'publishDraft', draftId: draft.draftId, markdown: draft.markdown });
  const [receipt] = await queue.list();
  assert.equal(receipt.state.status, 'published');
  assert.equal(receipt.approval.approvedMarkdown, undefined);
  assert.equal(await readFile(path.join(vault.folderPath, draft.destination.filename), 'utf8'), draft.markdown);
  harness.panel.shutdown();
});
