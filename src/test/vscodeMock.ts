import Module = require('node:module');
export const config: Record<string, unknown> = { maxContextFiles: 5, syncFolder: '/tmp/vault', username: 'alice', maxInputTokens: 12000 };
export const watchers: FakeWatcher[] = [];
export class FakeWatcher {
  disposed = false;
  create?: (uri: { fsPath: string }) => void;
  change?: (uri: { fsPath: string }) => void;
  delete?: (uri: { fsPath: string }) => void;
  onDidCreate(fn: typeof this.create) { this.create = fn; }
  onDidChange(fn: typeof this.change) { this.change = fn; }
  onDidDelete(fn: typeof this.delete) { this.delete = fn; }
  dispose() { this.disposed = true; }
}
export class CancellationError extends Error {}
export class CancellationTokenSource {
  private listeners = new Set<() => void>();
  token = { isCancellationRequested: false, onCancellationRequested: (fn: () => void) => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; } };
  cancel() { this.token.isCancellationRequested = true; this.listeners.forEach(fn => fn()); }
  dispose() { this.listeners.clear(); }
}
export const modelState = { calls: 0, models: [] as any[] };
export const quickPickState = { select: undefined as ((items: readonly any[]) => unknown) | undefined };
export const informationMessages: string[] = [];
export const participantRequests = new Map<string, (...args: any[]) => unknown>();
export class ChatRequestTurn {
  constructor(public prompt: string, public participant = 'contextsync.assistant') {}
}
export class ChatResponseMarkdownPart {
  public value: { value: string };
  constructor(text: string) { this.value = { value: text }; }
}
export class ChatResponseTurn {
  constructor(
    public response: ChatResponseMarkdownPart[],
    public result: { metadata?: Record<string, unknown> },
    public participant = 'contextsync.assistant',
  ) {}
}
export const dialogState = { paths: undefined as { fsPath: string }[] | undefined, warningAction: undefined as string | undefined };
export const registeredCommands = new Map<string, (...args: any[]) => unknown>();
export const configurationListeners = new Set<(event: { affectsConfiguration: (key: string) => boolean }) => void>();
const disposable = () => ({ dispose() {} });
export const vscodeMock = {
  lm: { selectChatModels: async (selector: { id?: string }) => { modelState.calls++; return modelState.models.filter(model => !selector.id || model.id === selector.id); } },
  CancellationError, CancellationTokenSource,
  commands: { registerCommand: (name: string, fn: (...args: any[]) => unknown) => { registeredCommands.set(name, fn); return disposable(); } },
  ChatRequestTurn, ChatResponseTurn, ChatResponseMarkdownPart,
  chat: { createChatParticipant: (id: string, handler: (...args: any[]) => unknown) => {
    participantRequests.set(id, handler);
    return { dispose: () => participantRequests.delete(id) };
  } },
  workspace: { onDidChangeConfiguration: (fn: (event: { affectsConfiguration: (key: string) => boolean }) => void) => { configurationListeners.add(fn); return { dispose: () => configurationListeners.delete(fn) }; }, getConfiguration: () => ({ get: (key: string) => config[key] }), createFileSystemWatcher: () => { const watcher = new FakeWatcher(); watchers.push(watcher); return watcher; } },
  window: { showOpenDialog: async () => dialogState.paths, registerWebviewPanelSerializer: disposable, showQuickPick: async (items: readonly any[]) => quickPickState.select?.(items), showInformationMessage: (message: string) => { informationMessages.push(message); }, showWarningMessage: () => dialogState.warningAction, showErrorMessage: () => undefined },
  RelativePattern: class { constructor(public base: unknown, public pattern: string) {} },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
  LanguageModelChatMessage: { User: (content: string) => ({ role: 1, content }), Assistant: (content: string) => ({ role: 2, content }) },
};
const loader = Module as unknown as { _load: (name: string, ...args: unknown[]) => unknown };
const original = loader._load;
loader._load = function(name: string, ...args: unknown[]) { return name === 'vscode' ? vscodeMock : original.call(this, name, ...args); };
