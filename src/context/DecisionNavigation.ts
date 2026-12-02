import * as vscode from 'vscode';
import type { NoteRef } from '../decisionContracts';
import type { CollectionRegistry } from './CollectionRegistry';

export async function openDecisionNote(registry: CollectionRegistry, ref: NoteRef, filename: string): Promise<void> {
  const scope = await registry.resolveScope();
  const uri = await registry.noteUri(ref, filename, scope);
  if (uri) {
    await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: true });
  } else {
    vscode.window.showWarningMessage('ContextSync: This note is unavailable in the current scope.');
  }
}

export async function openDecisionHistory(registry: CollectionRegistry): Promise<void> {
  const scope = await registry.resolveScope();
  const { history, revision } = registry.decisionHistory(scope);
  if (!history.length) {
    vscode.window.showInformationMessage('ContextSync: No notes in the current scope.');
    return;
  }
  const priority = { conflict: 0, invalid: 1, current: 2, superseded: 3 };
  const picked = await vscode.window.showQuickPick(
    [...history].sort((a, b) => priority[a.status] - priority[b.status]).map(entry => ({
      label: entry.file.topic || entry.file.filename,
      description: `${entry.status} · ${entry.file.reviewed ? 'Reviewed decision' : 'Legacy summary'}`,
      detail: [`${entry.file.ref.collectionId}/${entry.file.filename}`, entry.detail].filter(Boolean).join(' · '),
      entry,
    })),
    { placeHolder: 'Open a decision or inspect its sources', matchOnDescription: true, matchOnDetail: true },
  );
  if (!picked) return;
  const { file } = picked.entry;
  const latest = await registry.resolveScope();
  if (latest.signature !== scope.signature || !await registry.noteUri(file.ref, file.filename, latest)) return;
  const sources = file.reviewed?.sources ?? [];
  if (!sources.length) {
    await openDecisionNote(registry, file.ref, file.filename);
    return;
  }

  const action = await vscode.window.showQuickPick([
    { label: 'Open vault note', source: undefined },
    ...sources.map(source => ({
      label: source.kind === 'file' ? source.path : source.url,
      description: source.kind === 'file' ? 'Repository file' : 'Pull request',
      source,
    })),
  ], { placeHolder: 'Choose a note or source' });
  if (!action) return;
  if (!action.source) {
    await openDecisionNote(registry, file.ref, file.filename);
    return;
  }
  const current = await registry.resolveScope();
  if (current.signature !== scope.signature || registry.decisionHistory(current).revision !== revision) return;
  const uri = await registry.sourceUri(action.source, current);
  if (!uri) {
    vscode.window.showWarningMessage('ContextSync: This source is unavailable or outside the active repository.');
  } else if (action.source.kind === 'pull-request') {
    await vscode.env.openExternal(uri);
  } else {
    const position = new vscode.Position((action.source.line ?? 1) - 1, 0);
    await vscode.window.showTextDocument(uri, { preview: true, selection: new vscode.Range(position, position) });
  }
}
