// Shared boundaries for reviewed publication and scoped retrieval.
export const DECISION_NOTE_SCHEMA_VERSION = 1;

export interface NoteRef {
  readonly collectionId: string;
  readonly noteId: string;
}

export type CollectionScope =
  | { readonly kind: 'repo'; readonly repoId: string }
  | { readonly kind: 'shared' };

export interface VaultCollection {
  readonly id: string;
  readonly scope: CollectionScope;
  readonly folderPath: string;
}

export type DecisionSource =
  | { readonly kind: 'pull-request'; readonly url: string }
  | { readonly kind: 'file'; readonly repoId: string; readonly path: string; readonly line?: number };

// ref and scope come from the local vault mapping when reading a note.
export interface ReviewedDecisionNote {
  readonly schemaVersion: typeof DECISION_NOTE_SCHEMA_VERSION;
  readonly ref: NoteRef;
  readonly scope: CollectionScope;
  readonly author: string;
  readonly createdAt: string;
  readonly topic: string;
  readonly summary: string;
  readonly decision: string;
  readonly sources: readonly DecisionSource[];
  readonly supersedes?: NoteRef;
}

export interface PublicationDestination {
  readonly collectionId: string;
  readonly vaultPath: string;
  readonly filename: string;
}

export interface DecisionDraft {
  readonly draftId: string;
  readonly note: ReviewedDecisionNote;
  readonly destination: PublicationDestination;
  readonly markdown: string;
  readonly canonicalVaultPath?: string;
}

// Approval snapshots the whole payload. Retries reuse it verbatim.
export interface PublicationMetadata {
  readonly jobId: string;
  readonly note: NoteRef;
  readonly destination: PublicationDestination;
  readonly approvedAt: string;
}

export interface ApprovedPublication extends PublicationMetadata {
  readonly approvedMarkdown: string;
  readonly vaultIdentity: string;
}

export type PublicationState =
  | { readonly status: 'pending' }
  | { readonly status: 'failed' | 'conflict'; readonly message: string }
  | { readonly status: 'published'; readonly publishedAt: string };

export interface PublicationJob {
  readonly approval: PublicationMetadata & {
    readonly approvedMarkdown?: string;
    readonly vaultIdentity?: string;
  };
  readonly sha256: string;
  readonly state: PublicationState;
}

export interface PublicationQueue {
  enqueue(approval: ApprovedPublication): Promise<PublicationJob>;
  list(): Promise<readonly PublicationJob[]>;
  retry(jobId: string): Promise<PublicationJob>;
  reauthorize(approval: ApprovedPublication): Promise<PublicationJob>;
  discard(jobId: string): Promise<void>;
}

export interface ScopedRetrievalRequest {
  readonly query: string;
  readonly repoId?: string;
  // Resolve this allowlist from local configuration before calling retrieval.
  readonly eligibleCollectionIds: readonly string[];
}

export interface RankedDecisionResult {
  readonly ref: NoteRef;
  readonly filename: string;
  readonly kind: 'reviewed' | 'legacy';
  readonly topic: string;
  readonly excerpts: readonly string[];
  readonly score: number;
  readonly graph?: { readonly path: readonly NoteRef[]; readonly distance: number };
}

export interface FittedContextReference {
  readonly kind: RankedDecisionResult['kind'];
  readonly ref: NoteRef;
  readonly filename: string;
  readonly topic: string;
}

export type VaultHealth = {
  readonly collectionId: string;
  readonly lastSuccessfulScanAt?: string;
} & (
  | { readonly status: 'unscanned' | 'ready' }
  | { readonly status: 'unavailable'; readonly message: string }
);
