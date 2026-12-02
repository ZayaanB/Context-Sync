import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { DecisionSource, NoteRef, VaultCollection, VaultHealth } from '../decisionContracts';
import { ContextManager, IndexedContextFile } from './ContextManager';
import { FileWatcher } from './FileWatcher';
import { decisionLifecycle, noteKey } from './DecisionLifecycle';
import { decisionIdPattern } from './reviewedDecisionParsing';

const runFile = promisify(execFile);
const AVAILABILITY_CHECK_MS = 30_000;

interface VaultIndex {
  readonly collection: VaultCollection;
  readonly identity: string;
  readonly manager: ContextManager;
  readonly watcher: FileWatcher;
  readonly ready: Promise<void>;
}

export interface ResolvedCollectionScope {
  readonly signature: string;
  readonly repoId?: string;
  readonly collections: readonly VaultCollection[];
  readonly preferredVault?: VaultCollection;
  readonly unavailableCollectionIds: readonly string[];
  readonly vaultHealth: readonly VaultHealth[];
  readonly legacy: boolean;
}

export interface RepositoryLookup {
  (uri: vscode.Uri): Promise<string | undefined>;
}

export function repositoryIdFromRemote(value: string): string | undefined {
  const scp = value.includes('://') ? null : /^(?:[^@/:\s]+@)?([^/:\s]+):([^/].*)$/.exec(value);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
    const repoPath = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) ||
        !url.hostname || !repoPath.includes('/') ||
        !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(repoPath) ||
        repoPath.split('/').some(segment => segment === '.' || segment === '..')) return undefined;
    // Preserve case on repository hosts that use case-sensitive path namespaces.
    const host = url.host.toLowerCase();
    return `${host}/${url.hostname === 'github.com' ? repoPath.toLowerCase() : repoPath}`;
  } catch {
    return undefined;
  }
}

async function lookupRepository(uri: vscode.Uri): Promise<string | undefined> {
  if (uri.scheme !== 'file') return undefined;
  try {
    const base = (await stat(uri.fsPath)).isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
    const { stdout } = await runFile('git', ['-C', base, 'config', '--local', '--get', 'remote.origin.url'], {
      timeout: 2000, windowsHide: true,
    });
    return repositoryIdFromRemote(stdout.trim());
  } catch {
    return undefined;
  }
}

function userSetting<T>(config: vscode.WorkspaceConfiguration, name: string): T | undefined {
  // The machine-local vault paths must never be supplied by repository settings.
  const inspected = config.inspect?.<T>(name);
  return inspected ? inspected.globalValue ?? inspected.defaultValue : config.get<T>(name);
}

function configuredCollections(): { collections: VaultCollection[]; legacy: boolean } {
  const config = vscode.workspace.getConfiguration('contextSync');
  const repos = userSetting<unknown>(config, 'repoVaults');
  const shared = userSetting<unknown>(config, 'sharedVaults');
  const repoEntries = Array.isArray(repos) ? repos : [];
  const sharedEntries = Array.isArray(shared) ? shared : [];
  if (!repoEntries.length && !sharedEntries.length) {
    const folderPath = userSetting<string>(config, 'syncFolder');
    return {
      collections: typeof folderPath === 'string' && path.isAbsolute(folderPath)
        ? [{ id: 'legacy', folderPath: path.normalize(folderPath), scope: { kind: 'shared' } }]
        : [],
      legacy: true,
    };
  }

  const collections = new Map<string, VaultCollection>();
  const duplicateIds = new Set<string>();
  const add = (entry: unknown, kind: 'repo' | 'shared') => {
    if (!entry || typeof entry !== 'object') return;
    const { id, repoId, folderPath, enabled } = entry as Record<string, unknown>;
    if (typeof id !== 'string' || !decisionIdPattern.test(id) ||
        typeof folderPath !== 'string' || !path.isAbsolute(folderPath) ||
        (kind === 'repo' && (typeof repoId !== 'string' || !repoId.trim())) ||
        (kind === 'shared' && enabled !== true)) return;
    if (collections.has(id)) duplicateIds.add(id);
    collections.set(id, {
      id, folderPath: path.normalize(folderPath),
      scope: kind === 'repo' ? { kind, repoId: repoId as string } : { kind },
    });
  };
  repoEntries.forEach(entry => add(entry, 'repo'));
  sharedEntries.forEach(entry => add(entry, 'shared'));
  for (const id of duplicateIds) collections.delete(id);
  return { collections: [...collections.values()].sort((a, b) => a.id.localeCompare(b.id)), legacy: false };
}

function vaultKey(collection: VaultCollection): string {
  return JSON.stringify(collection);
}

async function folderIdentity(folderPath: string): Promise<string | undefined> {
  try {
    await access(folderPath, constants.R_OK | constants.X_OK);
    const [resolved, info] = await Promise.all([realpath(folderPath), stat(folderPath)]);
    if (info.isDirectory()) return JSON.stringify([resolved, info.dev, info.ino]);
  } catch { /* unavailable */ }
  return undefined;
}

export class CollectionRegistry {
  private readonly _indexes = new Map<string, VaultIndex>();
  private readonly _ranker = new ContextManager();
  private readonly _lastScans = new Map<string, string>();
  private readonly _availabilityTimer: NodeJS.Timeout;
  private readonly _listeners = new Set<() => void>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _currentScope?: ResolvedCollectionScope;
  private _resolution?: Promise<ResolvedCollectionScope>;
  private _generation = 0;
  private _lifecycle?: { files: IndexedContextFile[]; state: ReturnType<typeof decisionLifecycle> };
  private _selectedRepo?: string;
  private _lastDetectedRepo?: string;
  private _lastEditorUri = vscode.window.activeTextEditor?.document.uri;
  private _disposed = false;

  constructor(private readonly _lookup: RepositoryLookup = lookupRepository) {
    this._availabilityTimer = setInterval(() => {
      if (this.collections.length) void this.resolveScope().catch(error => console.error('ContextSync: vault availability check failed', error));
    }, AVAILABILITY_CHECK_MS);
    this._availabilityTimer.unref();
    const watchEditor = vscode.window.onDidChangeActiveTextEditor?.(editor => {
      if (!editor || editor.document.uri.toString() === this._lastEditorUri?.toString()) return;
      this._lastEditorUri = editor.document.uri;
      this._invalidate(false);
    });
    const watchFolders = vscode.workspace.onDidChangeWorkspaceFolders?.(() => {
      this._lastEditorUri = vscode.window.activeTextEditor?.document.uri;
      this._lastDetectedRepo = undefined;
      this._invalidate(true);
    });
    const watchSettings = vscode.workspace.onDidChangeConfiguration(event => {
      if (['repoVaults', 'sharedVaults', 'syncFolder'].some(name => event.affectsConfiguration(`contextSync.${name}`))) {
        this._invalidate(false);
      }
    });
    if (watchEditor) this._disposables.push(watchEditor);
    if (watchFolders) this._disposables.push(watchFolders);
    this._disposables.push(watchSettings);
  }

  get collections(): readonly VaultCollection[] { return configuredCollections().collections; }
  get currentScope(): ResolvedCollectionScope | undefined { return this._currentScope; }

  public onDidChange(listener: () => void): vscode.Disposable {
    this._listeners.add(listener);
    return { dispose: () => { this._listeners.delete(listener); } };
  }

  public async refresh(): Promise<ResolvedCollectionScope> {
    for (const id of this._indexes.keys()) this._removeIndex(id);
    this._invalidate(false, false);
    return this.resolveScope();
  }

  public async selectRepo(): Promise<void> {
    const repos = new Set(this.collections.flatMap(collection => collection.scope.kind === 'repo' ? [collection.scope.repoId] : []));
    if (!repos.size) return;
    const selected = await vscode.window.showQuickPick([...repos], { placeHolder: 'Select the repository for Context Sync' });
    if (selected && !this._disposed) {
      this._selectedRepo = selected;
      this._invalidate(false, false);
      await this.resolveScope();
    }
  }

  public async resolveScope(): Promise<ResolvedCollectionScope> {
    const generation = this._generation;
    if (this._disposed) return { signature: 'disposed', collections: [], unavailableCollectionIds: [], vaultHealth: [], legacy: false };
    const work = this._resolution ?? (this._resolution = this._resolveScope(generation));
    try {
      const scope = await work;
      return generation === this._generation ? scope : this.resolveScope();
    } finally {
      if (this._resolution === work) this._resolution = undefined;
    }
  }

  public retrieve(query: string, scope: ResolvedCollectionScope) {
    const current = this._currentScope;
    if (!current || current.signature !== scope.signature) return { block: '', results: [], revision: '', issues: 0 };
    return this._ranker.buildScopedContext(query, this.decisionHistory(current));
  }

  public decisionHistory(scope: ResolvedCollectionScope) {
    if (this._currentScope?.signature !== scope.signature) return decisionLifecycle([]);
    const files = this._eligibleFiles(this._currentScope.collections.map(collection => collection.id));
    const cached = this._lifecycle;
    if (cached && cached.files.length === files.length && files.every((file, i) => file === cached.files[i])) {
      return cached.state;
    }
    const state = decisionLifecycle(files);
    this._lifecycle = { files, state };
    return state;
  }

  public async noteUri(ref: NoteRef, filename: string, scope: ResolvedCollectionScope): Promise<vscode.Uri | undefined> {
    const collection = scope.collections.find(vault => vault.id === ref.collectionId);
    const index = collection && this._indexes.get(collection.id);
    if (!index || this._currentScope?.signature !== scope.signature) return undefined;
    const file = [...index.manager.files].find(entry => entry.filename === filename && entry.ref && noteKey(entry.ref) === noteKey(ref));
    if (!file) return undefined;
    const target = path.join(collection.folderPath, file.filename);
    try {
      const [info, identity] = await Promise.all([lstat(target), folderIdentity(collection.folderPath)]);
      if (!info.isFile() || identity !== index.identity || this._currentScope?.signature !== scope.signature) return undefined;
      return vscode.Uri.file(target);
    } catch {
      return undefined;
    }
  }

  public async sourceUri(source: DecisionSource, scope: ResolvedCollectionScope): Promise<vscode.Uri | undefined> {
    if (this._currentScope?.signature !== scope.signature) return undefined;
    if (source.kind === 'pull-request') {
      const url = new URL(source.url);
      if (url.protocol === 'https:' && !url.username && !url.password &&
          /\/(?:pull|pull-requests|merge_requests)\/[1-9]\d*\/?$/.test(url.pathname)) {
        return vscode.Uri.parse(url.href);
      }
      return undefined;
    }

    if (source.repoId !== scope.repoId) return undefined;
    const active = vscode.window.activeTextEditor?.document.uri;
    const folders = (vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri);
    const candidates = active && vscode.workspace.getWorkspaceFolder?.(active) ? [active, ...folders] : folders;
    for (const uri of candidates) {
      if (uri.scheme !== 'file' || await this._lookup(uri) !== source.repoId) continue;
      try {
        const directory = (await stat(uri.fsPath)).isDirectory() ? uri.fsPath : path.dirname(uri.fsPath);
        const { stdout } = await runFile('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { timeout: 2000, windowsHide: true });
        const root = await realpath(stdout.trim());
        const target = await realpath(path.resolve(root, source.path));
        const relative = path.relative(root, target);
        if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relative) && (await stat(target)).isFile() &&
            this._currentScope?.signature === scope.signature) return vscode.Uri.file(target);
      } catch {
        // An absent file or an unavailable checkout cannot be opened.
      }
    }
    return undefined;
  }

  public buildContextBlock(query: string, scope: ResolvedCollectionScope): string {
    return this.retrieve(query, scope).block;
  }

  public getLoadedFileNames(scope = this._currentScope): string[] {
    return scope && this._currentScope?.signature === scope.signature
      ? this._eligibleFiles(this._currentScope.collections.map(collection => collection.id)).map(file => scope.legacy ? file.filename : `${file.ref!.collectionId}:${file.filename}`)
      : [];
  }

  public fileCount(scope = this._currentScope): number {
    return this.getLoadedFileNames(scope).length;
  }

  public dispose(): void {
    this._disposed = true;
    clearInterval(this._availabilityTimer);
    this._invalidate(false, false);
    for (const id of this._indexes.keys()) this._removeIndex(id);
    for (const disposable of this._disposables) disposable.dispose();
    this._listeners.clear();
  }

  private _eligibleFiles(collectionIds: readonly string[]): IndexedContextFile[] {
    return collectionIds.flatMap(id => [...(this._indexes.get(id)?.manager.files ?? [])]);
  }

  private _notify(): void {
    for (const listener of this._listeners) listener();
  }

  private _invalidate(resetSelection: boolean, resolve = true): void {
    this._generation++;
    this._resolution = undefined;
    this._currentScope = undefined;
    this._lifecycle = undefined;
    if (resetSelection) this._selectedRepo = undefined;
    this._notify();
    if (resolve && !this._disposed) void this.resolveScope().catch(err => console.error('ContextSync: scope resolution failed', err));
  }

  private _removeIndex(id: string): void {
    const index = this._indexes.get(id);
    if (!index) return;
    index.watcher.stop();
    index.manager.clear();
    this._indexes.delete(id);
  }

  private async _activeRepository(): Promise<string | undefined> {
    const active = vscode.window.activeTextEditor?.document.uri ?? this._lastEditorUri;
    if (active) {
      if (!vscode.workspace.getWorkspaceFolder?.(active)) return undefined;
      return this._lookup(active);
    }
    const folders = vscode.workspace.workspaceFolders;
    return folders?.length === 1 ? this._lookup(folders[0].uri) : undefined;
  }

  private async _resolveScope(generation: number): Promise<ResolvedCollectionScope> {
    const { collections, legacy } = configuredCollections();
    const detected = legacy ? undefined : await this._activeRepository();
    const alive = () => !this._disposed && generation === this._generation;
    const empty = { signature: 'unresolved', collections: [], unavailableCollectionIds: [], vaultHealth: [], legacy };
    if (!alive()) return empty;
    if (detected && detected !== this._lastDetectedRepo) {
      if (this._lastDetectedRepo !== undefined) this._selectedRepo = undefined;
      this._lastDetectedRepo = detected;
    }
    const repoId = legacy ? undefined : this._selectedRepo ?? detected;
    const eligible = collections.filter(collection => collection.scope.kind === 'shared' || collection.scope.repoId === repoId);
    const identities = await Promise.all(collections.map(async collection => [collection.id, await folderIdentity(collection.folderPath)] as const));
    const identityById = new Map(identities);
    const identityCounts = new Map<string, number>();
    for (const [, identity] of identities) {
      if (identity) identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
    }
    if (!alive()) return empty;

    const available = eligible.filter(collection => {
      const identity = identityById.get(collection.id);
      return identity !== undefined && identityCounts.get(identity) === 1;
    });
    const byId = new Map(available.map(collection => [collection.id, collection]));
    for (const [id, index] of this._indexes) {
      const collection = byId.get(id);
      if (!collection || index.identity !== identityById.get(id) || vaultKey(index.collection) !== vaultKey(collection)) this._removeIndex(id);
    }
    await Promise.all(available.map(collection => this._loadIndex(collection, identityById.get(collection.id)!)));
    if (!alive()) return empty;

    const configuredKeys = new Set(collections.map(vaultKey));
    for (const key of this._lastScans.keys()) {
      if (!configuredKeys.has(key)) this._lastScans.delete(key);
    }
    const vaultHealth: VaultHealth[] = eligible.map(collection => {
      const key = vaultKey(collection);
      const lastScan = this._indexes.get(collection.id)?.manager.lastSuccessfulScanAt;
      if (lastScan) this._lastScans.set(key, lastScan);
      const lastSuccessfulScanAt = this._lastScans.get(key);
      return lastScan
        ? { collectionId: collection.id, status: 'ready', lastSuccessfulScanAt }
        : { collectionId: collection.id, status: 'unavailable', lastSuccessfulScanAt,
            message: 'The folder could not be accessed or indexed. Check that it is available locally and try Sync Now.' };
    });

    const ready = available.filter(collection => this._indexes.get(collection.id)?.manager.scanAvailable);
    const repoVaults = eligible.filter(vault => vault.scope.kind === 'repo');
    const preferredVault = repoVaults.length === 1 && ready.includes(repoVaults[0])
      ? repoVaults[0]
      : repoVaults.length === 0 && ready.length === 1 ? ready[0] : undefined;
    const signature = JSON.stringify([repoId ?? null, ready.map(collection => [vaultKey(collection), identityById.get(collection.id)])]);
    const previous = this._currentScope;
    const unavailableCollectionIds = eligible.filter(collection => !ready.includes(collection)).map(collection => collection.id);
    const scope = { signature, repoId, collections: ready, preferredVault, unavailableCollectionIds, vaultHealth, legacy };
    this._currentScope = scope;
    if (previous?.signature !== scope.signature ||
        JSON.stringify(previous.vaultHealth) !== JSON.stringify(vaultHealth)) this._notify();
    return scope;
  }

  private async _loadIndex(collection: VaultCollection, identity: string): Promise<void> {
    const existing = this._indexes.get(collection.id);
    if (existing) {
      await existing.ready;
      if (existing.manager.scanAvailable) return;
      if (this._indexes.get(collection.id) !== existing) return;
      this._removeIndex(collection.id);
    }

    const manager = new ContextManager(collection);
    let started = false;
    const watcher = new FileWatcher(manager, () => { if (started) this._notify(); });
    const ready = watcher.start(collection.folderPath).then(() => { started = true; });
    this._indexes.set(collection.id, { collection, identity, manager, watcher, ready });
    await ready;
  }
}
