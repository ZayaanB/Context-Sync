import type { DecisionDraft, FittedContextReference, NoteRef, PublicationState, VaultHealth } from './decisionContracts';

// chat types
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  private?: boolean;
  knowledgeRevision?: string;
  sources?: FittedContextReference[];
}

export interface ChatSession {
  id: string;
  username: string;
  messages: ChatMessage[];
  startedAt: string;
  topic?: string;
  tags?: string[];
  selectedModel?: string;
  exportedMessageCount?: number;
}

export interface CopilotModel {
  id: string;
  name: string;
  vendor: string;
  family: string;
}

// context types
export interface ContextFile {
  filename: string;
  username: string;
  topic: string;
  tags: string[];
  summary: string;
  keyDecisions: string[];
  links: string[];
  modifiedAt: Date;
  tokens: string[];
}

// webview messages
export type WebviewMessage =
  | { type: 'sendMessage'; content: string }
  | { type: 'newSession' }
  | { type: 'openDecisionHistory' }
  | { type: 'openNote'; ref: NoteRef; filename: string }
  | { type: 'createDraft' }
  | { type: 'discardDraft'; draftId: string }
  | { type: 'publishDraft'; draftId: string; markdown: string }
  | { type: 'setPrivacy'; enabled: boolean }
  | { type: 'setModel'; modelId: string }
  | { type: 'requestModels' }
  | { type: 'ready'; messages?: ChatMessage[]; sessionId?: string; scope?: string };

// extension messages
export type ExtensionMessage =
  | { type: 'addMessage'; message: ChatMessage }
  | { type: 'setLoading'; loading: boolean }
  | { type: 'syncStatus'; status: string; fileCount: number; fileNames: string[]; vaults?: readonly VaultHealth[] }
  | { type: 'scopeLabel'; label?: string }
  | { type: 'decisionIssues'; count: number }
  | { type: 'draftReady'; draft: DecisionDraft }
  | { type: 'draftBusy'; busy: boolean }
  | { type: 'draftCleared' }
  | { type: 'publicationStatus'; state: PublicationState }
  | { type: 'sessionReset' }
  | { type: 'sessionInfo'; id: string; scope?: string }
  | { type: 'sessionRestored'; messages: ChatMessage[] }
  | { type: 'configWarning'; warnings: string[] }
  | { type: 'modelList'; models: CopilotModel[] }
  | { type: 'error'; message: string };
