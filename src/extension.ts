import * as vscode from 'vscode';
import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { ChatPanel, ChatPanelDependencies } from './chat/ChatPanel';
import { ChatHandler } from './chat/ChatHandler';
import { DurablePublicationQueue } from './chat/DurablePublicationQueue';
import { discardGlobalLegacy, globalLegacyPending, migrateLegacyPending } from './chat/LegacyPublicationRecovery';
import { PendingExport, PendingExports } from './chat/PendingExports';
import { CollectionRegistry } from './context/CollectionRegistry';
import { openDecisionHistory, openDecisionNote } from './context/DecisionNavigation';
import { fittedSources, teamPrompt } from './llm/teamPrompt';
import { ContextManager } from './context/ContextManager';
import { selectVsCodeModel } from './utils/ModelSelector';
import { ANTHROPIC_KEY_SECRET, OPENAI_KEY_SECRET, setModelAccessInformation } from './llm/ModelRouter';
import { fitPrompt, modelInputBudget } from './llm/promptBudget';
import { ChatTurn } from './llm/types';

const PARTICIPANT_ID = 'contextsync.assistant';

function scopeFingerprint(signature: string): string {
  return createHash('sha256').update(signature).digest('hex');
}

function sameVaultPath(left: string, right: string): boolean {
  const normalized = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalized(left) === normalized(right);
}

function legacyJobId(entry: PendingExport): string {
  return `legacy-${scopeFingerprint(JSON.stringify([entry.session.id, entry.revision, entry.destination])).slice(0, 48)}`;
}

function scopedHistory(history: vscode.ChatContext['history'], scope: string): ChatTurn[] {
  const turns: ChatTurn[] = [];
  for (let index = history.length - 1; index >= Math.max(1, history.length - 20); index -= 2) {
    const response = history[index];
    const request = history[index - 1];
    if (!(response instanceof vscode.ChatResponseTurn) || !(request instanceof vscode.ChatRequestTurn)
      || response.participant !== PARTICIPANT_ID || request.participant !== PARTICIPANT_ID
      || response.result.metadata?.contextSyncScope !== scope) break;
    const text = response.response
      .filter((part): part is vscode.ChatResponseMarkdownPart => part instanceof vscode.ChatResponseMarkdownPart)
      .map(part => part.value.value)
      .join('');
    if (!text) break;
    turns.unshift({ role: 'user', content: request.prompt }, { role: 'assistant', content: text });
  }
  return turns;
}

let activeRegistry: CollectionRegistry | undefined;

export function activate(context: vscode.ExtensionContext) {
  setModelAccessInformation(context.languageModelAccessInformation);

  const contextManager = new ContextManager();
  const registry = new CollectionRegistry();
  activeRegistry = registry;
  const storagePath = context.storageUri?.scheme === 'file'
    ? context.storageUri.fsPath : undefined;
  const pending = new PendingExports(context.workspaceState, storagePath && path.join(storagePath, 'legacy-recovery.json'));
  const publicationQueue = new DurablePublicationQueue(context.workspaceState, storagePath && path.join(storagePath, 'publications'));
  void publicationQueue.migrateReceipts().catch(err => console.error('ContextSync: receipt migration failed', err));
  const historyNonce = randomUUID();

  const panelDependencies: ChatPanelDependencies = {
    publicationQueue,
    getVaultHealth: () => registry.currentScope?.vaultHealth ?? [],
    getDecisionIssues: () => registry.currentScope
      ? registry.decisionHistory(registry.currentScope).issues : 0,
    openDecisionHistory: () => openDecisionHistory(registry),
    openNote: (ref, filename) => openDecisionNote(registry, ref, filename),
    chatHandler: new ChatHandler(contextManager, context.secrets, registry),
    resolveVault: async () => {
      const scope = await registry.resolveScope();
      if (!scope.collections.length) {
        throw new Error('Select a repository with an available vault or configure a shared collection before creating a draft.');
      }
      if (scope.collections.length === 1) return scope.collections[0];
      const selected = await vscode.window.showQuickPick(scope.collections.map(vault => ({
        label: vault.id,
        description: vault.scope.kind === 'repo' ? vault.scope.repoId : 'Shared collection',
        detail: vault.folderPath,
        vault,
      })), { placeHolder: 'Choose where to publish this decision' });
      return selected?.vault;
    },
    resolveVaultById: id => registry.collections.find(vault => vault.id === id),
    getEligibleVaultById: async id => (await registry.resolveScope()).collections.find(vault => vault.id === id),
    getScopeLabel: () => registry.currentScope?.repoId ?? (registry.currentScope?.legacy ? 'Single vault' : 'Shared collections'),
    scopeKey: async () => (await registry.resolveScope()).signature,
    getContextFiles: () => registry.currentScope ? registry.getLoadedFileNames(registry.currentScope) : [],
  };
  const openChat = () => ChatPanel.createOrShow(context.extensionUri, contextManager, context.secrets, panelDependencies);
  context.subscriptions.push(registry, registry.onDidChange(() => {
    void ChatPanel.onScopeChanged()
      .then(() => ChatPanel.notifyContextUpdated(contextManager))
      .catch(err => console.error('ContextSync: scope update failed', err));
  }));
  void registry.refresh().catch(err => console.error('ContextSync: vault refresh failed', err));

  const chooseDestination = async () => (await vscode.window.showOpenDialog({
    canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
    openLabel: 'Use this vault', title: 'Choose the original vault for the pending conversation',
  }))?.[0]?.fsPath;

  context.subscriptions.push(vscode.commands.registerCommand('contextSync.recoverPending', async () => {
    await publicationQueue.migrateReceipts();
    let legacyAvailable = true;
    try {
      await pending.refresh();
    } catch (error) {
      legacyAvailable = false;
      console.warn('ContextSync: Cannot read legacy recovery records.', error);
      vscode.window.showWarningMessage('ContextSync: Legacy recovery records could not be read. Approved publications are still available.');
    }
    const jobs = await publicationQueue.list();
    const knownJobs = new Set(jobs.map(job => job.approval.jobId));
    const legacyItems: { label: string; detail: string; entry: PendingExport; global: boolean }[] = [];
    for (const entry of legacyAvailable ? pending.list() : []) {
      if (knownJobs.has(legacyJobId(entry))) {
        await pending.acknowledge(entry.session.id, entry.revision);
      } else {
        legacyItems.push({ label: `Legacy conversation: ${entry.session.id}`, detail: entry.destination || 'Original vault unknown', entry, global: false });
      }
    }
    const global = globalLegacyPending(context.globalState);
    if (global) legacyItems.push({ label: `Legacy conversation: ${global.session.id}`, detail: 'Older global recovery', entry: global, global: true });

    const jobItems = jobs.filter(job => job.state.status !== 'published').map(job => ({
      label: `${job.state.status}: ${job.approval.destination.filename}`,
      detail: job.approval.destination.vaultPath,
      job,
    }));
    const items = [...legacyItems, ...jobItems];
    if (!items.length) {
      vscode.window.showInformationMessage('ContextSync: No pending publications.');
      return;
    }
    const item = await vscode.window.showQuickPick(items, { placeHolder: 'Select a conversation to review or a publication to manage' });
    if (!item) return;
    if ('job' in item) {
      const action = await vscode.window.showQuickPick(['Retry publication', 'Review destination', 'Discard queued publication']);
      if (action === 'Retry publication') {
        const result = await publicationQueue.retry(item.job.approval.jobId);
        if (result.state.status === 'published') vscode.window.showInformationMessage('ContextSync: Published locally.');
        else if ('message' in result.state) vscode.window.showErrorMessage(result.state.message);
      } else if (action === 'Review destination') {
        const vault = registry.collections.find(collection => collection.id === item.job.approval.note.collectionId);
        if (!vault) {
          vscode.window.showWarningMessage('ContextSync: Configure the original collection before reviewing its destination.');
          return;
        }
        openChat();
        await ChatPanel.currentPanel?.reviewPublication(item.job, vault);
      } else if (action === 'Discard queued publication') {
        await publicationQueue.discard(item.job.approval.jobId);
      }
      return;
    }

    let { entry } = item;
    const remaining = entry.session.messages.slice(entry.session.exportedMessageCount ?? 0);
    const hasExchange = remaining.some(message => message.role === 'user') &&
      remaining.some(message => message.role === 'assistant');
    const actions = hasExchange ? ['Review conversation', 'Discard conversation'] : ['Discard conversation'];
    const action = await vscode.window.showQuickPick(actions, {
      placeHolder: hasExchange ? 'Manage the legacy conversation' : 'This conversation has no complete exchange to review',
    });
    if (action === 'Discard conversation') {
      const confirmed = await vscode.window.showWarningMessage(
        `Discard legacy conversation "${entry.session.id}" from local recovery?`, { modal: true }, 'Discard',
      );
      if (confirmed === 'Discard') {
        if (item.global) await discardGlobalLegacy(context.globalState, entry);
        else await pending.acknowledge(entry.session.id, entry.revision);
      }
      return;
    }
    if (action !== 'Review conversation') return;
    if (item.global) {
      await migrateLegacyPending(pending, context.globalState, chooseDestination);
      const migrated = pending.get(entry.session.id);
      if (!migrated || !migrated.destination || globalLegacyPending(context.globalState)?.session.id === entry.session.id) return;
      entry = migrated;
    }
    await registry.resolveScope();
    const folder = entry.destination || await chooseDestination();
    if (!folder) return;
    const vault = registry.collections.find(collection => sameVaultPath(collection.folderPath, folder));
    if (!vault) {
      vscode.window.showWarningMessage('ContextSync: Add the original vault to your configured collections before reviewing this conversation.');
      return;
    }
    if (!entry.destination) {
      await pending.put(entry.session, folder);
      const saved = pending.get(entry.session.id);
      if (!saved || !sameVaultPath(saved.destination, folder)) {
        vscode.window.showWarningMessage('ContextSync: The original vault changed in another window. Reopen recovery.');
        return;
      }
      entry = saved;
    }
    openChat();
    await ChatPanel.currentPanel?.reviewConversation(
      entry.session, vault, () => pending.acknowledge(entry.session.id, entry.revision), legacyJobId(entry),
    );
  }));

  context.subscriptions.push(vscode.commands.registerCommand('contextSync.openChat', openChat));
  context.subscriptions.push(vscode.commands.registerCommand('contextSync.decisionHistory', () => openDecisionHistory(registry)));
  context.subscriptions.push(vscode.commands.registerCommand('contextSync.selectRepo', () => registry.selectRepo()));

  // api keys live in secret storage never in settings
  const registerKeyCommand = (command: string, secretKey: string, provider: string) => {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, async () => {
        const key = await vscode.window.showInputBox({
          prompt: `${provider} API key (leave empty to clear the stored key)`,
          password: true,
          ignoreFocusOut: true,
        });
        if (key === undefined) return; // cancelled
        if (key.trim() === '') {
          await context.secrets.delete(secretKey);
          vscode.window.showInformationMessage(`ContextSync: ${provider} API key cleared.`);
        } else {
          await context.secrets.store(secretKey, key.trim());
          vscode.window.showInformationMessage(
            `ContextSync: ${provider} API key stored. Reopen the chat panel to see the new models.`
          );
        }
      })
    );
  };
  registerKeyCommand('contextSync.setAnthropicKey', ANTHROPIC_KEY_SECRET, 'Anthropic');
  registerKeyCommand('contextSync.setOpenAiKey', OPENAI_KEY_SECRET, 'OpenAI');

  // restore the chat panel after a window reload
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer('contextSyncChat', {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel) {
        ChatPanel.revive(panel, context.extensionUri, contextManager, context.secrets, panelDependencies);
      },
    })
  );

  context.subscriptions.push(vscode.commands.registerCommand('contextSync.syncNow', async () => {
    const scope = await registry.refresh();
    const indexed = registry.getLoadedFileNames(scope).length;
    if (scope.unavailableCollectionIds.length) {
      vscode.window.showWarningMessage(
        `ContextSync: ${indexed} context files indexed locally. Vaults unavailable: ${scope.unavailableCollectionIds.join(', ')}.`,
      );
    } else {
      vscode.window.showInformationMessage(`ContextSync: ${indexed} context files indexed locally.`);
    }
    return { indexed, vaults: scope.vaultHealth };
  }));

  const participant = vscode.chat.createChatParticipant(
    PARTICIPANT_ID,
    async (request, chatContext, stream, token): Promise<vscode.ChatResult | void> => {
      const cancel = new vscode.CancellationTokenSource();
      const cancellation = token.onCancellationRequested(() => cancel.cancel());
      let scopeSignature: string | undefined;
      let revision: string | undefined;
      const scopeListener = registry.onDidChange(() => {
        if (scopeSignature === undefined) return;
        const current = registry.currentScope;
        if (current?.signature !== scopeSignature ||
            (revision !== undefined && registry.decisionHistory(current).revision !== revision)) cancel.cancel();
      });
      try {
        const scope = await registry.resolveScope();
        scopeSignature = scope.signature;
        if (token.isCancellationRequested || cancel.token.isCancellationRequested) return;

        const [model] = await selectVsCodeModel();
        if (cancel.token.isCancellationRequested) return;
        if (!model) {
          stream.markdown('No Copilot model available. Make sure GitHub Copilot is signed in.');
          return;
        }

        const context = registry.retrieve(request.prompt, scope);
        revision = context.revision;
        if (!context.block) stream.markdown('> No relevant team context found in the selected collections.\n\n');
        if (context.issues) {
          stream.markdown(`> ${context.issues} unresolved note(s) excluded from search. Use **ContextSync: Decision History** to review them.\n\n`);
        }

        const fingerprint = scopeFingerprint(`${historyNonce}:${scope.signature}:${context.revision}`);
        const turns = teamPrompt(request.prompt, scopedHistory(chatContext.history, fingerprint), context);
        const toMessage = (turn: ChatTurn) => turn.role === 'user'
          ? vscode.LanguageModelChatMessage.User(turn.content)
          : vscode.LanguageModelChatMessage.Assistant(turn.content);
        const fitted = await fitPrompt(turns, modelInputBudget(model.maxInputTokens), async turn => model.countTokens(toMessage(turn), cancel.token));
        const latest = await registry.resolveScope();
        if (cancel.token.isCancellationRequested || latest.signature !== scope.signature ||
            registry.decisionHistory(latest).revision !== context.revision) return;
        const response = await model.sendRequest(fitted.map(toMessage), {}, cancel.token);
        for await (const chunk of response.text) {
          if (cancel.token.isCancellationRequested) return;
          stream.markdown(chunk);
        }
        const current = await registry.resolveScope();
        if (cancel.token.isCancellationRequested || current.signature !== scope.signature ||
            registry.decisionHistory(current).revision !== context.revision) return;
        for (const source of fittedSources(fitted)) {
          const uri = await registry.noteUri(source.ref, source.filename, current);
          if (cancel.token.isCancellationRequested) return;
          if (uri) stream.reference(uri);
        }
        return { metadata: { contextSyncScope: fingerprint } };
      } catch (err) {
        if (!cancel.token.isCancellationRequested) {
          stream.markdown(`ContextSync request failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        scopeListener.dispose();
        cancellation.dispose();
        cancel.dispose();
      }
    },
  );

  // follow-up button opens the full panel
  participant.followupProvider = {
    provideFollowups(
      _result: vscode.ChatResult,
      _context: vscode.ChatContext,
      _token: vscode.CancellationToken
    ) {
      return [
        {
          prompt: '',
          label: '$(comment-discussion) Open ContextSync Panel',
          command: 'contextSync.openChat',
        },
      ];
    },
  };

  context.subscriptions.push(participant);
}

export function deactivate(): void {
  activeRegistry?.dispose();
  activeRegistry = undefined;
  ChatPanel.currentPanel?.shutdown();
}
