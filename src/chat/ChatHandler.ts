import * as vscode from 'vscode';
import { ContextManager } from '../context/ContextManager';
import { CollectionRegistry } from '../context/CollectionRegistry';
import { ChatSession, CopilotModel } from '../types';
import { ChatTurn } from '../llm/types';
import { fittedSources, teamPrompt } from '../llm/teamPrompt';
import type { FittedContextReference } from '../decisionContracts';
import { completeWithModel, listAllModels } from '../llm/ModelRouter';

export interface ChatReply {
  content: string;
  sources: FittedContextReference[];
  revision?: string;
}

const MAX_HISTORY_MESSAGES = 20;

export class ChatHandler {
  public readonly contextManager: ContextManager;
  private readonly _secrets: vscode.SecretStorage;

  constructor(contextManager: ContextManager, secrets: vscode.SecretStorage, private readonly _registry?: CollectionRegistry) {
    this.contextManager = contextManager;
    this._secrets = secrets;
  }

  public async getAvailableModels(allowSelection = true): Promise<CopilotModel[]> {
    try {
      return await listAllModels(this._secrets, allowSelection);
    } catch {
      return [];
    }
  }

  public async sendMessage(
    session: ChatSession, token: vscode.CancellationToken, expectedScopeSignature?: string,
  ): Promise<ChatReply> {
    if (!session.selectedModel) {
      const models = await this.getAvailableModels();
      if (!models.length) throw new Error('No language model available. Refresh models or configure an API key.');
      session.selectedModel = models[0].id;
    }
    const registry = this._registry;
    if (!registry) {
      const content = await completeWithModel(session.selectedModel, this._buildTurns(session), { token }, this._secrets);
      return { content, sources: [] };
    }

    // The caller captures the scope before appending or replaying any session history.
    const scope = await registry.resolveScope();
    if (!expectedScopeSignature || expectedScopeSignature !== scope.signature || token.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
    const request = new vscode.CancellationTokenSource();
    const cancelWithParent = token.onCancellationRequested(() => request.cancel());
    const cancelOnScopeChange = registry.onDidChange(() => {
      if (registry.currentScope?.signature !== scope.signature) request.cancel();
    });
    try {
      const question = session.messages[session.messages.length - 1].content;
      const context = registry.retrieve(question, scope);
      const turns = this._buildTurns(session, () => context, context.revision);
      let sources: FittedContextReference[] = [];
      const checkRevision = async () => {
        const latest = await registry.resolveScope();
        if (request.token.isCancellationRequested || latest.signature !== scope.signature ||
            registry.decisionHistory(latest).revision !== context.revision) throw new vscode.CancellationError();
      };
      const beforeSend = async (fitted: readonly ChatTurn[]) => {
        await checkRevision();
        sources = fittedSources(fitted);
      };
      const content = await completeWithModel(session.selectedModel, turns, { token: request.token, beforeSend }, this._secrets);
      await checkRevision();
      return { content, sources, revision: context.revision };
    } finally {
      cancelOnScopeChange.dispose();
      cancelWithParent.dispose();
      request.dispose();
    }
  }

  private _buildTurns(
    session: ChatSession,
    retrieve: (query: string) => Parameters<typeof teamPrompt>[2] = query => ({ block: this.contextManager.buildContextBlock(query) }),
    revision?: string,
  ): ChatTurn[] {
    const privateTurn = session.messages[session.messages.length - 1]?.private;
    const recent = session.messages.filter(msg => privateTurn || !msg.private).slice(-MAX_HISTORY_MESSAGES);
    const question = recent.pop()?.content ?? '';
    const history: ChatTurn[] = [];
    for (let index = recent.length - 1; index >= 1; index -= 2) {
      const reply = recent[index];
      const user = recent[index - 1];
      if (reply.role !== 'assistant' || user.role !== 'user' ||
          (revision !== undefined && reply.knowledgeRevision !== revision)) break;
      history.unshift({ role: 'user', content: user.content }, { role: 'assistant', content: reply.content });
    }
    return teamPrompt(question, history, retrieve(question));
  }
}
