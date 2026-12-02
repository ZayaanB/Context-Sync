import * as path from 'node:path';
import type { Memento } from 'vscode';
import type { ChatSession } from '../types';
import { isPendingExport, PendingExport, PendingExports } from './PendingExports';

export const PENDING_SESSION_KEY = 'contextSync.pendingSession';

export function globalLegacyPending(globalState: Pick<Memento, 'get'>): PendingExport | undefined {
  const session = globalState.get<ChatSession>(PENDING_SESSION_KEY);
  const candidate = { session, destination: '', revision: session?.messages?.length };
  return isPendingExport(candidate) ? candidate : undefined;
}

export async function discardGlobalLegacy(globalState: Pick<Memento, 'get' | 'update'>, entry: PendingExport): Promise<void> {
  if (JSON.stringify(globalState.get(PENDING_SESSION_KEY)) === JSON.stringify(entry.session)) {
    await globalState.update(PENDING_SESSION_KEY, undefined);
  }
}

// Migrate a global legacy transcript into the workspace's local review queue.
// This helper never calls a model or writes a shared note.
export async function migrateLegacyPending(
  pending: PendingExports,
  globalState: Pick<Memento, 'get' | 'update'>,
  chooseDestination: () => Promise<string | undefined>,
): Promise<void> {
  const candidate = globalLegacyPending(globalState);
  if (!candidate) return;

  const sameLegacy = () => JSON.stringify(globalState.get(PENDING_SESSION_KEY)) === JSON.stringify(candidate.session);
  const current = pending.get(candidate.session.id);
  const destination = current?.destination || await chooseDestination();
  if (!destination || !path.isAbsolute(destination) || !sameLegacy()) return;

  const latest = pending.get(candidate.session.id);
  const entry = latest && latest.revision >= candidate.revision ? latest : candidate;
  await pending.put(entry.session, path.resolve(destination));
  await discardGlobalLegacy(globalState, candidate);
}
