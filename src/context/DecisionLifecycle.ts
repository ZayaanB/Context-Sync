import { createHash } from 'node:crypto';
import type { NoteRef } from '../decisionContracts';
import type { IndexedContextFile } from './ContextManager';

export type DecisionStatus = 'current' | 'superseded' | 'conflict' | 'invalid';
export interface DecisionHistoryEntry {
  readonly file: IndexedContextFile & { ref: NoteRef };
  readonly status: DecisionStatus;
  readonly detail?: string;
}

export function noteKey(ref: NoteRef): string {
  return `${ref.collectionId}:${ref.noteId}`;
}

export function decisionLifecycle(files: Iterable<IndexedContextFile>) {
  const grouped = new Map<string, DecisionHistoryEntry['file'][]>();
  for (const file of files) {
    if (!file.ref) continue;
    const key = noteKey(file.ref);
    const group = grouped.get(key) ?? [];
    group.push(file as DecisionHistoryEntry['file']);
    grouped.set(key, group);
  }

  const notes = new Map<string, DecisionHistoryEntry>();
  const duplicates: DecisionHistoryEntry[] = [];
  for (const [key, group] of grouped) {
    group.sort((a, b) => a.filename.localeCompare(b.filename));
    if (group.some(file => file.digest !== group[0].digest)) {
      duplicates.push(...group.map(file => ({ file, status: 'conflict' as const, detail: 'Different files use the same note ID.' })));
    } else {
      notes.set(key, { file: group[0], status: 'current' });
    }
  }

  const parents = new Map<string, string>();
  const problems = new Map<string, string>();
  for (const [key, { file }] of notes) {
    const target = file.reviewed?.supersedes;
    if (!target) continue;
    const parent = noteKey(target);
    if (target.collectionId !== file.ref.collectionId) {
      problems.set(key, 'A replacement must target a note in the same collection.');
    } else if (!notes.has(parent)) {
      problems.set(key, grouped.has(parent) ? 'The original note has conflicting copies.' : 'The original note is missing.');
    } else {
      parents.set(key, parent);
    }
  }

  // Each replacement has one predecessor. Walk chains iteratively to handle deep histories.
  const checked = new Set<string>();
  for (const start of notes.keys()) {
    const chain = new Set<string>();
    let cursor: string | undefined = start;
    let problem: string | undefined;
    while (cursor !== undefined) {
      problem = problems.get(cursor);
      if (problem || checked.has(cursor)) break;
      if (chain.has(cursor)) {
        problem = 'The replacement chain contains a cycle.';
        break;
      }
      chain.add(cursor);
      cursor = parents.get(cursor);
    }
    for (const key of chain) {
      checked.add(key);
      if (problem) problems.set(key, problem);
    }
  }

  const children = new Map<string, string[]>();
  for (const [child, parent] of parents) {
    if (problems.has(child)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(child);
    children.set(parent, siblings);
  }

  const conflicts = new Set<string>();
  const pending: string[] = [];
  for (const [parent, replacements] of children) {
    if (replacements.length > 1) pending.push(parent);
  }
  for (const { file } of duplicates) {
    const target = file.reviewed?.supersedes;
    if (target?.collectionId === file.ref.collectionId && notes.has(noteKey(target))) {
      pending.push(noteKey(target));
    }
  }
  while (pending.length) {
    const key = pending.pop()!;
    if (conflicts.has(key)) continue;
    conflicts.add(key);
    for (const child of children.get(key) ?? []) pending.push(child);
  }

  const current = new Map<string, IndexedContextFile>();
  const history = [...duplicates];
  const revision = createHash('sha256');
  for (const [key, { file }] of notes) {
    const problem = problems.get(key);
    if (problem) history.push({ file, status: 'invalid', detail: problem });
    else if (conflicts.has(key)) history.push({ file, status: 'conflict', detail: 'Conflicting replacements need maintainer review.' });
    else if (children.has(key)) history.push({ file, status: 'superseded' });
    else {
      history.push({ file, status: 'current' });
      current.set(key, file);
    }
  }
  history.sort((a, b) => noteKey(a.file.ref).localeCompare(noteKey(b.file.ref)) || a.file.filename.localeCompare(b.file.filename));
  for (const { file, status } of history) {
    revision.update(JSON.stringify([file.ref, file.filename, status, file.digest ?? file.modifiedAt.getTime()]));
  }
  const issues = history.filter(entry => entry.status === 'conflict' || entry.status === 'invalid').length;
  return { history, current, issues, revision: revision.digest('hex') };
}
