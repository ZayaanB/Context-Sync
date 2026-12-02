import { config, configurationListeners, quickPickState, vscodeMock } from './vscodeMock';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { CollectionRegistry, repositoryIdFromRemote } from '../context/CollectionRegistry';
import { pilotQuestions, pilotVaults, storefrontSyncConflict } from './fixtures/decisionVaults';

test('Git remote identities match across clone transports without including credentials', () => {
  assert.equal(repositoryIdFromRemote('git@github.com:Acme/Billing.git'), 'github.com/acme/billing');
  assert.equal(repositoryIdFromRemote('https://token@github.com/acme/billing.git'), 'github.com/acme/billing');
  assert.equal(repositoryIdFromRemote('ssh://git@example.com:9922/Team/Repo.git'), 'example.com:9922/Team/Repo');
  assert.equal(repositoryIdFromRemote('/some/local/path'), undefined);
});

test('scoped collections omit cross-repo edges, unavailable caches, and conflicting reviewed notes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'contextsync-scope-'));
  const registry = new CollectionRegistry();
  const original = { ...config };
  try {
    const collections = await Promise.all(pilotVaults.map(async ({ collection, files }) => {
      const folderPath = path.join(root, collection.folderPath);
      await mkdir(folderPath);
      await Promise.all(files.map(file => writeFile(path.join(folderPath, file.filename), file.markdown)));
      return { ...collection, folderPath };
    }));
    config.repoVaults = collections.flatMap(collection => collection.scope.kind === 'repo'
      ? [{ id: collection.id, folderPath: collection.folderPath, repoId: collection.scope.repoId }]
      : []);
    config.sharedVaults = collections.filter(collection => collection.scope.kind === 'shared')
      .map(collection => ({ id: collection.id, folderPath: collection.folderPath, enabled: true }));
    config.retrievalMode = 'hybrid';

    const ambiguous = await registry.resolveScope();
    assert.deepEqual(ambiguous.collections.map(collection => collection.id), ['engineering']);

    quickPickState.select = items => items.includes('acme/storefront') ? 'acme/storefront' : undefined;
    await registry.selectRepo();
    const storefront = await registry.resolveScope();
    assert.deepEqual(storefront.collections.map(collection => collection.id), ['engineering', 'repo-a']);
    assert.equal(storefront.preferredVault?.id, 'repo-a');
    const query = pilotQuestions.currentDecision.query;
    const result = registry.retrieve(query, storefront);
    assert.match(result.block, /repo-a:deployment-v2/);
    assert.match(result.block, /engineering:release-policy/);
    assert.doesNotMatch(result.block, /repo-b|Billing/);
    assert.ok(result.results.every(entry => entry.ref.collectionId !== 'repo-b'));
    assert.deepEqual(registry.retrieve(pilotQuestions.noAnswer.query, storefront).results, []);

    const storefrontPath = path.join(root, 'repo-a');
    await writeFile(path.join(storefrontPath, storefrontSyncConflict.filename), storefrontSyncConflict.markdown);
    await writeFile(path.join(storefrontPath, 'unsupported.md'), storefrontSyncConflict.markdown.replace('schemaVersion: 1', 'schemaVersion: 9'));
    await registry.refresh();
    const conflicted = await registry.resolveScope();
    assert.doesNotMatch(registry.retrieve(query, conflicted).block, /repo-a:deployment-v2|Fridays/);
    assert.ok(!registry.getLoadedFileNames(conflicted).some(name => name.includes('unsupported')));

    await rename(path.join(root, 'engineering'), path.join(root, 'moved-engineering'));
    const inaccessible = await registry.resolveScope();
    assert.deepEqual(inaccessible.unavailableCollectionIds, ['engineering']);
    assert.equal(registry.retrieve(query, conflicted).block, '');
    assert.doesNotMatch(registry.retrieve(query, inaccessible).block, /engineering/);

    quickPickState.select = () => 'acme/billing';
    await registry.selectRepo();
    const billing = await registry.resolveScope();
    assert.match(registry.retrieve('Billing deployment', billing).block, /repo-b:billing-deployment/);
    assert.doesNotMatch(registry.retrieve('Billing deployment', billing).block, /repo-a/);

    config.repoVaults = [];
    config.sharedVaults = [{ id: 'engineering', folderPath: path.join(root, 'engineering'), enabled: false }];
    const notifications: (string | undefined)[] = [];
    const listener = registry.onDidChange(() => notifications.push(registry.currentScope?.signature));
    for (const listener of configurationListeners) listener({ affectsConfiguration: key => key === 'contextSync.repoVaults' });
    assert.equal(registry.currentScope, undefined);
    assert.equal(registry.retrieve('Billing deployment', billing).block, '');
    assert.deepEqual((await registry.resolveScope()).collections, []);
    assert.equal(notifications[0], undefined);
    listener.dispose();
  } finally {
    registry.dispose();
    quickPickState.select = undefined;
    for (const key of Object.keys(config)) delete config[key];
    Object.assign(config, original);
    await rm(root, { recursive: true, force: true });
  }
});

test('repo changes invalidate cached scope but focusing the panel keeps the editor repository', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'contextsync-editors-'));
  type Editor = { document: { uri: { fsPath: string; toString(): string } } };
  const win = vscodeMock.window as typeof vscodeMock.window & {
    activeTextEditor?: Editor;
    onDidChangeActiveTextEditor?: (fn: (editor: Editor | undefined) => void) => { dispose(): void };
  };
  const workspace = vscodeMock.workspace as typeof vscodeMock.workspace & {
    getWorkspaceFolder?: (uri: Editor['document']['uri']) => object;
  };
  const originalRepoVaults = config.repoVaults;
  let changed: ((editor: Editor | undefined) => void) | undefined;
  win.onDidChangeActiveTextEditor = fn => { changed = fn; return { dispose() {} }; };
  workspace.getWorkspaceFolder = () => ({});
  const editor = (name: string): Editor => ({ document: { uri: { fsPath: name, toString: () => name } } });
  const repoA = editor('acme/storefront');
  const repoB = editor('acme/billing');
  win.activeTextEditor = repoA;
  const registry = new CollectionRegistry(async uri => uri.fsPath);
  try {
    config.repoVaults = [
      { id: 'repo-a', repoId: 'acme/storefront', folderPath: path.join(root, 'repo-a') },
      { id: 'repo-b', repoId: 'acme/billing', folderPath: path.join(root, 'repo-b') },
    ];
    await mkdir(path.join(root, 'repo-a'));
    await mkdir(path.join(root, 'repo-b'));
    const first = await registry.resolveScope();
    win.activeTextEditor = undefined;
    changed?.(undefined);
    assert.equal((await registry.resolveScope()).signature, first.signature);
    win.activeTextEditor = repoB;
    changed?.(repoB);
    assert.equal(registry.currentScope, undefined);
    assert.equal((await registry.resolveScope()).preferredVault?.id, 'repo-b');
    assert.equal(registry.retrieve('deployment', first).block, '');
  } finally {
    registry.dispose();
    delete win.activeTextEditor;
    delete win.onDidChangeActiveTextEditor;
    delete workspace.getWorkspaceFolder;
    config.repoVaults = originalRepoVaults;
    await rm(root, { recursive: true, force: true });
  }
});

test('decision history keeps originals and surfaces invalid or competing replacements', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'contextsync-decisions-'));
  const registry = new CollectionRegistry();
  const prior = config.syncFolder;
  const [original, replacement] = pilotVaults[0].files;
  const write = (filename: string, markdown: string) =>
    writeFile(path.join(root, filename), markdown.replace('"collectionId":"repo-a"', '"collectionId":"legacy"'));
  try {
    config.syncFolder = root;
    await write(original.filename, original.markdown);
    await write(replacement.filename, replacement.markdown);
    let scope = await registry.resolveScope();
    assert.deepEqual(registry.decisionHistory(scope).history.map(entry => [entry.file.ref.noteId, entry.status]), [
      ['deployment-v1', 'superseded'], ['deployment-v2', 'current'],
    ]);
    assert.match(registry.buildContextBlock('Storefront deployment', scope), /Tuesdays/);
    assert.doesNotMatch(registry.buildContextBlock('Storefront deployment', scope), /midnight/);
    assert.ok(await registry.noteUri({ collectionId: 'legacy', noteId: 'deployment-v1' }, original.filename, scope));
    assert.equal(await registry.noteUri({ collectionId: 'repo-b', noteId: 'deployment-v1' }, original.filename, scope), undefined);
    assert.equal(await registry.noteUri({ collectionId: 'legacy', noteId: 'deployment-v1' }, '../deployment.md', scope), undefined);

    await write('alternative.md', replacement.markdown.replace('id: deployment-v2', 'id: deployment-other'));
    await write('missing.md', replacement.markdown.replace('id: deployment-v2', 'id: replacement-missing').replace('"noteId":"deployment-v1"', '"noteId":"absent"'));
    await write('cycle.md', replacement.markdown.replace('id: deployment-v2', 'id: cycle').replace('"noteId":"deployment-v1"', '"noteId":"cycle"'));
    await write('foreign.md', replacement.markdown.replace('id: deployment-v2', 'id: foreign').replace('"collectionId":"repo-a"', '"collectionId":"repo-b"'));
    await registry.refresh();
    scope = await registry.resolveScope();
    const { history } = registry.decisionHistory(scope);
    assert.equal(history.filter(entry => entry.status === 'conflict').length, 3);
    assert.equal(history.filter(entry => entry.status === 'invalid').length, 3);
    assert.equal(registry.buildContextBlock('Storefront deployment', scope), '');
  } finally {
    registry.dispose();
    config.syncFolder = prior;
    await rm(root, { recursive: true, force: true });
  }
});

test('refresh reconciles missed events and reconnect rebuilds the vault without losing scan history', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'contextsync-reconcile-'));
  const vault = path.join(root, 'vault');
  const offline = path.join(root, 'offline');
  const prior = config.syncFolder;
  const registry = new CollectionRegistry();
  const [original, replacement] = pilotVaults[0].files;
  const legacy = (markdown: string) => markdown.replace('"collectionId":"repo-a"', '"collectionId":"legacy"');
  const put = (filename: string, markdown: string) => writeFile(path.join(vault, filename), legacy(markdown));
  try {
    await mkdir(vault);
    config.syncFolder = vault;
    await put(original.filename, original.markdown);
    await put('pending.md', ''); // An unhydrated or partially copied note.
    await put('publish.md.tmp', original.markdown);

    const first = await registry.resolveScope();
    assert.deepEqual(registry.getLoadedFileNames(first), [original.filename]);
    assert.equal(first.vaultHealth[0].status, 'ready');
    assert.ok(first.vaultHealth[0].lastSuccessfulScanAt);

    // No fake watcher events are sent. An explicit scan reconciles the missed changes.
    await rm(path.join(vault, original.filename));
    await put('pending.md', original.markdown);
    await put(replacement.filename, replacement.markdown);
    const refreshed = await registry.refresh();
    assert.deepEqual(registry.getLoadedFileNames(refreshed).sort(), [replacement.filename, 'pending.md'].sort());
    assert.match(registry.buildContextBlock('Storefront deployment', refreshed), /Tuesdays/);

    await rename(vault, offline);
    const missing = await registry.resolveScope();
    assert.equal(missing.vaultHealth[0].status, 'unavailable');
    assert.equal(missing.vaultHealth[0].lastSuccessfulScanAt, refreshed.vaultHealth[0].lastSuccessfulScanAt);
    assert.equal(registry.buildContextBlock('Storefront deployment', missing), '');

    await writeFile(path.join(offline, 'conflict.md'), legacy(storefrontSyncConflict.markdown));
    await rename(offline, vault);
    const restored = await registry.resolveScope();
    assert.equal(restored.vaultHealth[0].status, 'ready');
    assert.ok(restored.vaultHealth[0].lastSuccessfulScanAt);
    assert.equal(registry.buildContextBlock('Storefront deployment', restored), '');
    assert.equal(registry.decisionHistory(restored).issues, 3);
  } finally {
    registry.dispose();
    config.syncFolder = prior;
    await rm(root, { recursive: true, force: true });
  }
});
