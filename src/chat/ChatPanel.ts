import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { ChatHandler } from './ChatHandler';
import { ContextManager } from '../context/ContextManager';
import { ChatSession, ExtensionMessage, WebviewMessage } from '../types';
import { MarkdownExporter } from '../markdown/MarkdownExporter';
import { DecisionDraft, NoteRef, PublicationJob, PublicationQueue, VaultCollection, VaultHealth } from '../decisionContracts';
import { parseReviewedDecision } from '../context/reviewedDecisionParsing';
import { readVaultIdentity } from '../context/VaultIdentity';
const MAX_DRAFT_BYTES = 64 * 1024;

export interface ChatPanelDependencies {
  publicationQueue: PublicationQueue;
  resolveVault: () => VaultCollection | undefined | Promise<VaultCollection | undefined>;
  scopeKey: () => string | Promise<string>;
  resolveVaultById?: (id: string) => VaultCollection | undefined | Promise<VaultCollection | undefined>;
  getEligibleVaultById?: (id: string) => VaultCollection | undefined | Promise<VaultCollection | undefined>;
  getScopeLabel?: () => string | undefined | Promise<string | undefined>;
  getContextFiles?: () => string[] | Promise<string[]>;
  chatHandler?: ChatHandler;
  getVaultHealth?: () => readonly VaultHealth[];
  getDecisionIssues?: () => number;
  openDecisionHistory?: () => Promise<void>;
  openNote?: (ref: NoteRef, filename: string) => Promise<void>;
}

interface ActiveDraft {
  draft: DecisionDraft;
  vaultIdentity: string;
  reauthorize?: boolean;
  recoveryVault?: VaultCollection;
  onApproved?: () => Promise<void>;
}

export class ChatPanel {
  public static currentPanel: ChatPanel | undefined;
  private readonly _handler: ChatHandler;
  private readonly _exporter: MarkdownExporter;
  private _session: ChatSession;
  private _sessionScope?: string;
  private _privacyMode = false;
  private _activeRequest?: vscode.CancellationTokenSource;
  private _draftRequest?: vscode.CancellationTokenSource;
  private _selectingVault = false;
  private _draft?: ActiveDraft;
  private _publishing = false;
  private readonly _disposables: vscode.Disposable[] = [];
  private _disposed = false;

  public static createOrShow(extensionUri: vscode.Uri, manager: ContextManager, secrets: vscode.SecretStorage, dependencies: ChatPanelDependencies) {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;
    if (this.currentPanel) {
      this.currentPanel._panel.reveal(column);
      return;
    }
    const panel = vscode.window.createWebviewPanel('contextSyncChat', 'ContextSync Chat', column, {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'src', 'webview')],
      retainContextWhenHidden: true,
    });
    this.currentPanel = new ChatPanel(panel, extensionUri, manager, secrets, dependencies);
  }

  public static revive(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, manager: ContextManager, secrets: vscode.SecretStorage, dependencies: ChatPanelDependencies) {
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'src', 'webview')] };
    this.currentPanel = new ChatPanel(panel, extensionUri, manager, secrets, dependencies, false);
  }

  public static notifyContextUpdated(manager: ContextManager): void {
    void this.currentPanel?._sendContextFiles(manager).catch(err => console.error('ContextSync: context status failed', err));
  }

  public static async onScopeChanged(): Promise<void> {
    const panel = this.currentPanel;
    if (panel) await panel._refreshScope();
  }

  private constructor(
    private readonly _panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    manager: ContextManager,
    secrets: vscode.SecretStorage,
    private readonly _dependencies: ChatPanelDependencies,
    private readonly _allowModelSelection = true,
  ) {
    this._handler = _dependencies.chatHandler ?? new ChatHandler(manager, secrets);
    this._exporter = new MarkdownExporter(manager, secrets);
    this._session = this._createNewSession();
    this._panel.webview.html = this._getHtml(extensionUri);
    this._panel.webview.onDidReceiveMessage((msg: WebviewMessage) => this._handleWebviewMessage(msg), null, this._disposables);
    this._panel.onDidDispose(() => this._dispose(), null, this._disposables);
  }

  private async _sendContextFiles(manager: ContextManager): Promise<void> {
    const scope = await this._dependencies.scopeKey();
    const label = await this._dependencies.getScopeLabel?.();
    const fileNames = this._dependencies.getContextFiles
      ? await this._dependencies.getContextFiles()
      : manager.getLoadedFileNames();
    if (scope !== await this._dependencies.scopeKey()) return;
    const vaults = this._dependencies.getVaultHealth?.();
    const status = vaults?.some(vault => vault.status === 'unavailable') ? 'Vault unavailable'
      : vaults && !vaults.length ? 'No vault selected' : 'Indexed locally';
    this._postMessage({ type: 'syncStatus', status, fileCount: fileNames.length, fileNames, vaults });
    this._postMessage({ type: 'scopeLabel', label });
    this._postMessage({ type: 'decisionIssues', count: this._dependencies.getDecisionIssues?.() ?? 0 });
  }

  private async _handleWebviewMessage(message: WebviewMessage): Promise<void> {
    try {
      if (!message || typeof message !== 'object' || this._disposed) return;
      switch (message.type) {
        case 'sendMessage':
          if (typeof message.content === 'string' && message.content.trim()) await this._handleUserMessage(message.content);
          break;
        case 'openDecisionHistory':
          await this._dependencies.openDecisionHistory?.();
          break;
        case 'openNote':
          if (typeof message.ref?.collectionId === 'string' && typeof message.ref.noteId === 'string' && typeof message.filename === 'string') {
            await this._dependencies.openNote?.(message.ref, message.filename);
          }
          break;
        case 'newSession':
          this._startNewSession();
          break;
        case 'setPrivacy':
          if (this._privacyMode !== (message.enabled === true)) this._startNewSession(message.enabled === true);
          break;
        case 'setModel':
          if (typeof message.modelId === 'string') this._session.selectedModel = message.modelId;
          break;
        case 'requestModels':
          await this._sendModelList(true);
          break;
        case 'createDraft':
          await this._createDraft();
          break;
        case 'discardDraft':
          if (!this._publishing && message.draftId === this._draft?.draft.draftId) this._clearDraft();
          break;
        case 'publishDraft':
          await this._publishDraft(message.draftId, message.markdown);
          break;
        case 'ready':
          await this._refreshScope();
          this._restoreSession(message);
          this._sendSessionInfo();
          ChatPanel.notifyContextUpdated(this._handler.contextManager);
          if (this._draft) this._postMessage({ type: 'draftReady', draft: this._draft.draft });
          await this._sendModelList();
          break;
      }
    } catch (err) {
      this._postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private async _refreshScope(): Promise<string> {
    const scope = await this._dependencies.scopeKey();
    if (this._disposed) return scope;
    const previous = this._sessionScope;
    this._sessionScope = scope;
    if (previous !== undefined && previous !== scope) {
      this._postMessage({ type: 'syncStatus', status: 'Loading context', fileCount: 0, fileNames: [] });
      this._startNewSession();
      ChatPanel.notifyContextUpdated(this._handler.contextManager);
    }
    return scope;
  }

  private async _sendModelList(allowSelection = this._allowModelSelection): Promise<void> {
    this._postMessage({ type: 'modelList', models: await this._handler.getAvailableModels(allowSelection) });
  }

  private async _handleUserMessage(content: string): Promise<void> {
    const session = this._session;
    const scope = await this._refreshScope();
    if (this._activeRequest || this._draftRequest || this._disposed || this._session !== session) return;
    const request = new vscode.CancellationTokenSource();
    this._activeRequest = request;
    const user = { role: 'user' as const, content, timestamp: new Date().toISOString(), private: this._privacyMode };
    session.messages.push(user);
    this._postMessage({ type: 'addMessage', message: user });
    this._postMessage({ type: 'setLoading', loading: true });
    try {
      const reply = await this._handler.sendMessage(session, request.token, scope);
      if (request.token.isCancellationRequested || this._session !== session || this._disposed) return;
      if (scope !== await this._refreshScope() || this._session !== session || this._disposed) return;
      const assistant = { role: 'assistant' as const, content: reply.content, timestamp: new Date().toISOString(), private: user.private,
        knowledgeRevision: reply.revision, sources: reply.sources };
      session.messages.push(assistant);
      this._postMessage({ type: 'addMessage', message: assistant });
    } catch (err) {
      if (!(err instanceof vscode.CancellationError) && !request.token.isCancellationRequested && this._session === session && !this._disposed) throw err;
    } finally {
      request.dispose();
      if (this._activeRequest === request) {
        this._activeRequest = undefined;
        this._postMessage({ type: 'setLoading', loading: false });
      }
    }
  }

  private _restoreSession(message: Extract<WebviewMessage, { type: 'ready' }>): void {
    if (this._session.messages.length || !Array.isArray(message.messages) || !message.messages.length) return;
    const validId = typeof message.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(message.sessionId);
    if (!validId || this._privacyMode || message.scope !== this._sessionScope) {
      this._postMessage({ type: 'sessionReset' });
      return;
    }
    const messages = message.messages.slice(-50).filter(msg => msg && !msg.private &&
      (msg.role === 'user' || msg.role === 'assistant') && typeof msg.content === 'string' && typeof msg.timestamp === 'string');
    this._session.id = message.sessionId!;
    this._session.messages = messages.map(({ role, content, timestamp, knowledgeRevision, sources }) => ({
      role, content, timestamp,
      knowledgeRevision: typeof knowledgeRevision === 'string' && /^[a-f0-9]{64}$/.test(knowledgeRevision) ? knowledgeRevision : undefined,
      sources: Array.isArray(sources) ? sources.slice(0, 50).filter(source => source &&
        typeof source.ref?.collectionId === 'string' && typeof source.ref.noteId === 'string' &&
        typeof source.filename === 'string' && typeof source.topic === 'string' &&
        (source.kind === 'legacy' || source.kind === 'reviewed')) : undefined,
    }));
    this._postMessage({ type: 'sessionRestored', messages: this._session.messages });
  }

  private _startNewSession(privacy = this._privacyMode): void {
    const selectedModel = this._session.selectedModel;
    this._activeRequest?.cancel();
    this._activeRequest = undefined;
    this._draftRequest?.cancel();
    this._draftRequest = undefined;
    this._clearDraft();
    this._privacyMode = privacy;
    this._session = this._createNewSession();
    this._session.selectedModel = selectedModel;
    this._postMessage({ type: 'setLoading', loading: false });
    this._postMessage({ type: 'draftBusy', busy: false });
    this._postMessage({ type: 'sessionReset' });
    this._sendSessionInfo();
  }

  private _sendSessionInfo(): void {
    this._postMessage({ type: 'sessionInfo', id: this._session.id, scope: this._sessionScope });
  }

  private async _createDraft(): Promise<void> {
    if (this._privacyMode) throw new Error('Private sessions cannot create decision drafts.');
    if (this._selectingVault || this._draftRequest || this._publishing) return;
    this._selectingVault = true;
    this._postMessage({ type: 'draftBusy', busy: true });
    try {
      const session = this._session;
      const scope = await this._refreshScope();
      if (this._session !== session) return;
      const vault = await this._dependencies.resolveVault();
      if (!vault || scope !== await this._refreshScope() || this._session !== session) return;
      await this._generateDraft(session, vault, crypto.randomUUID());
    } finally {
      this._selectingVault = false;
      this._postMessage({ type: 'draftBusy', busy: false });
    }
  }

  public async reviewConversation(session: ChatSession, vault: VaultCollection, onApproved?: () => Promise<void>, retainedJobId: string = crypto.randomUUID()): Promise<void> {
    await this._refreshScope();
    await this._generateDraft(session, vault, retainedJobId, { recoveryVault: vault, onApproved });
  }

  public async reviewPublication(job: PublicationJob, vault: VaultCollection): Promise<void> {
    const scope = await this._refreshScope();
    const verifiedVault = await readVaultIdentity(vault.folderPath);
    if (scope !== await this._refreshScope() || this._disposed || this._privacyMode) return;
    if (this._draft || this._draftRequest || this._publishing || this._selectingVault) {
      throw new Error('Finish or discard the open draft before reviewing a queued publication.');
    }
    const { approval } = job;
    const markdown = approval.approvedMarkdown;
    if (job.state.status === 'published' || !markdown || approval.note.collectionId !== vault.id) {
      throw new Error('The queued note is no longer available for review.');
    }
    const note = parseReviewedDecision(markdown, vault);
    if (!note || note.ref.noteId !== approval.note.noteId) throw new Error('The approved note could not be opened for review.');
    const draft: DecisionDraft = {
      draftId: approval.jobId, note, markdown, canonicalVaultPath: verifiedVault.canonicalPath,
      destination: { ...approval.destination, vaultPath: vault.folderPath },
    };
    this._draft = { draft, vaultIdentity: verifiedVault.identity, recoveryVault: vault, reauthorize: true };
    this._postMessage({ type: 'draftReady', draft });
  }

  private async _generateDraft(
    session: ChatSession,
    vault: VaultCollection,
    noteId: string,
    recovery?: Pick<ActiveDraft, 'recoveryVault' | 'onApproved'>,
  ): Promise<void> {
    if (this._disposed) return;
    if (this._privacyMode) throw new Error('Private sessions cannot create decision drafts.');
    if (this._activeRequest) throw new Error('Wait for the current reply before creating a draft.');
    if (this._draftRequest || this._publishing) return;
    if (this._draft) throw new Error('Publish or discard the open draft before creating another.');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(noteId) || !path.isAbsolute(vault.folderPath)) throw new Error('Invalid draft identity or vault.');
    const request = new vscode.CancellationTokenSource();
    this._draftRequest = request;
    const scope = this._sessionScope;
    this._postMessage({ type: 'draftBusy', busy: true });
    try {
      const verifiedVault = await readVaultIdentity(vault.folderPath);
      const snapshot = structuredClone(session);
      if (!snapshot.selectedModel) {
        snapshot.selectedModel = this._session.selectedModel ?? (await this._handler.getAvailableModels())[0]?.id;
        if (!snapshot.selectedModel) throw new Error('Choose a language model before creating a draft.');
      }
      if (request.token.isCancellationRequested) return;
      const generated = await this._exporter.draftDecision(snapshot, vault, noteId, request.token);
      const draft = { ...generated, canonicalVaultPath: verifiedVault.canonicalPath };
      if (request.token.isCancellationRequested || this._disposed || scope !== await this._refreshScope() || this._draftRequest !== request) return;
      this._draft = { draft, vaultIdentity: verifiedVault.identity, ...recovery };
      this._postMessage({ type: 'draftReady', draft });
    } catch (err) {
      if (!(err instanceof vscode.CancellationError) && !request.token.isCancellationRequested && !this._disposed) throw err;
    } finally {
      request.dispose();
      if (this._draftRequest === request) {
        this._draftRequest = undefined;
        this._postMessage({ type: 'draftBusy', busy: false });
      }
    }
  }

  private async _publishDraft(draftId: string, markdown: string): Promise<void> {
    if (this._publishing || this._privacyMode || this._disposed) return;
    const current = this._draft;
    if (!current || current.draft.draftId !== draftId) return;
    this._publishing = true;
    this._postMessage({ type: 'draftBusy', busy: true });
    try {
      await this._refreshScope();
      if (this._draft !== current || this._privacyMode || this._disposed) return;
      const { draft, recoveryVault } = current;
      const scope = this._sessionScope;
      const vault = recoveryVault
        ? await (this._dependencies.resolveVaultById ? this._dependencies.resolveVaultById(recoveryVault.id) : recoveryVault)
        : await (this._dependencies.getEligibleVaultById
          ? this._dependencies.getEligibleVaultById(draft.destination.collectionId)
          : this._dependencies.resolveVault());
      if (scope !== await this._refreshScope() || this._draft !== current || this._privacyMode || this._disposed) return;
      if (!vault || vault.id !== draft.destination.collectionId || vault.folderPath !== draft.destination.vaultPath) {
        this._clearDraft();
        throw new Error('The vault destination changed. Create and review a new draft before publishing.');
      }
      const verifiedVault = await readVaultIdentity(vault.folderPath);
      if (this._draft !== current || this._privacyMode || this._disposed) return;
      if (verifiedVault.identity !== current.vaultIdentity) {
        this._clearDraft();
        throw new Error('The vault directory changed. Create and review a new draft before publishing.');
      }
      if (typeof markdown !== 'string' || Buffer.byteLength(markdown, 'utf8') > MAX_DRAFT_BYTES) throw new Error('The draft exceeds the 64 KiB limit.');
      const parsed = parseReviewedDecision(markdown, vault);
      if (!parsed || parsed.ref.noteId !== draft.note.ref.noteId || parsed.author !== draft.note.author || parsed.createdAt !== draft.note.createdAt) {
        throw new Error('Keep the reviewed note ID, author, creation time, and valid Markdown format.');
      }
      const approval = {
        jobId: draft.draftId,
        note: parsed.ref,
        destination: draft.destination,
        approvedAt: new Date().toISOString(),
        approvedMarkdown: markdown,
        vaultIdentity: verifiedVault.identity,
      };
      const queue = this._dependencies.publicationQueue;
      const job = await (current.reauthorize ? queue.reauthorize(approval) : queue.enqueue(approval));
      if (this._draft === current) this._clearDraft();
      this._postMessage({ type: 'publicationStatus', state: job.state });
      await current.onApproved?.();
    } finally {
      this._publishing = false;
      this._postMessage({ type: 'draftBusy', busy: false });
    }
  }

  private _clearDraft(): void {
    this._draft = undefined;
    this._postMessage({ type: 'draftCleared' });
  }

  private _postMessage(message: ExtensionMessage): void {
    if (!this._disposed) void this._panel.webview.postMessage(message);
  }

  private _createNewSession(): ChatSession {
    const raw = vscode.workspace.getConfiguration('contextSync').get<string>('username') || 'user';
    const username = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
    const date = new Date().toISOString();
    return { id: `${username}_${date.split('T')[0]}_${crypto.randomBytes(8).toString('hex')}`, username, messages: [], startedAt: date };
  }

  private _getHtml(extensionUri: vscode.Uri): string {
    return fs.readFileSync(path.join(extensionUri.fsPath, 'src', 'webview', 'chat.html'), 'utf-8').replace(/{{NONCE}}/g, crypto.randomBytes(16).toString('hex'));
  }

  public shutdown(): void {
    this._dispose();
    this._panel.dispose();
  }

  private _dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._activeRequest?.cancel();
    this._draftRequest?.cancel();
    this._draft = undefined;
    if (ChatPanel.currentPanel === this) ChatPanel.currentPanel = undefined;
    this._disposables.forEach(disposable => disposable.dispose());
  }
}
