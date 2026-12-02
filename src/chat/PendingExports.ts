import type * as vscode from 'vscode';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileErrorCode, withWorkspaceLock, writeWorkspaceJson } from './WorkspaceFiles';
import { ChatSession } from '../types';

const KEY = 'contextSync.pendingExports.v2';
export interface PendingExport { session: ChatSession; destination: string; revision: number; }

export class PendingExports {
  private _entries: Record<string, PendingExport>;
  private _destinations = new Map<string, string>();
  private _acknowledged = new Map<string, number>();
  private _writes: Promise<void> = Promise.resolve();
  constructor(private readonly _state: vscode.Memento, private readonly _file?: string) {
    this._entries = this._readEntries(_state.get<unknown>(KEY));
  }

  private _readEntries(stored: unknown): Record<string, PendingExport> {
    const entries = Object.create(null) as Record<string, PendingExport>;
    if (stored && typeof stored === 'object') {
      for (const entry of Object.values(stored)) {
        if (isPendingExport(entry)) entries[entry.session.id] = entry;
      }
    }
    return entries;
  }

  private async _reload(): Promise<void> {
    if (!this._file) return;
    try {
      this._entries = this._readEntries(JSON.parse(await readFile(this._file, 'utf8')));
    } catch (error) {
      if (fileErrorCode(error) !== 'ENOENT') throw error;
      this._entries = this._readEntries(this._state.get<unknown>(KEY));
      await writeWorkspaceJson(this._file, this._entries);
    }
    // The file takes precedence even if another window missed this migration.
    if (this._state.get(KEY) !== undefined) await this._state.update(KEY, undefined);
  }

  private async _save(entries: Record<string, PendingExport>): Promise<void> {
    if (this._file) await writeWorkspaceJson(this._file, entries);
    else await this._state.update(KEY, structuredClone(entries));
  }

  public refresh(): Promise<void> {
    return this._schedule(async () => {});
  }
  public list(): PendingExport[] { return Object.values(this._entries).map(e => structuredClone(e)); }
  public get(id: string): PendingExport | undefined {
    const value = this._entries[id];
    return value ? structuredClone(value) : undefined;
  }
  public destinationFor(id: string): string | undefined { return this._entries[id]?.destination || this._destinations.get(id); }
  public put(session: ChatSession, destination: string): Promise<void> {
    const messages = session.messages.filter(message => !message.private);
    if (!messages.length) return Promise.resolve();
    const snapshot = structuredClone({ ...session, messages });
    return this._schedule(async () => {
      const current = this._entries[snapshot.id];
      const candidate = current && current.revision > snapshot.messages.length ? current.session : snapshot;
      const progress = Math.max(candidate.exportedMessageCount ?? 0, this._acknowledged.get(snapshot.id) ?? 0,
        current?.session.exportedMessageCount ?? 0);
      if (progress >= candidate.messages.length) return;
      const next = this._file ? Object.assign(Object.create(null) as Record<string, PendingExport>, this._entries) : this._entries;
      next[snapshot.id] = {
        session: { ...candidate, exportedMessageCount: progress },
        destination: this.destinationFor(snapshot.id) || destination,
        revision: candidate.messages.length,
      };
      // Retain newly captured conversations in memory even if disk writes fail.
      await this._save(next);
      this._entries = next;
    });
  }
  public acknowledge(id: string, revision: number): Promise<void> {
    return this._schedule(async () => {
      const entry = this._entries[id];
      const next = Object.assign(Object.create(null) as Record<string, PendingExport>, this._entries);
      if (entry && entry.revision <= revision) delete next[id];
      else if (entry) next[id] = {
        ...entry,
        session: { ...entry.session, exportedMessageCount: Math.max(entry.session.exportedMessageCount ?? 0, revision) },
      };
      await this._save(next);
      this._entries = next;
      if (entry?.destination) this._destinations.set(id, entry.destination);
      this._acknowledged.set(id, Math.max(revision, this._acknowledged.get(id) ?? 0));
    });
  }
  public flush(): Promise<void> { return this._writes; }
  private _schedule(work: () => Promise<void>): Promise<void> {
    const execute = () => this._file
      ? withWorkspaceLock(path.join(path.dirname(this._file), 'legacy-recovery-lock'), async () => {
        await this._reload();
        await work();
      })
      : work();
    this._writes = this._writes.catch(() => undefined).then(execute);
    return this._writes;
  }
}

export function isPendingExport(value: unknown): value is PendingExport {
  if (!value || typeof value !== 'object') return false;
  const e = value as PendingExport;
  const s = e.session;
  return typeof e.destination === 'string' && Number.isSafeInteger(e.revision) && e.revision > 0 &&
    !!s && typeof s.id === 'string' && typeof s.username === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s.id) && /^[A-Za-z0-9_-]{1,32}$/.test(s.username) &&
    typeof s.startedAt === 'string' && (s.selectedModel === undefined || typeof s.selectedModel === 'string') && Array.isArray(s.messages) && e.revision === s.messages.length &&
    s.messages.every(m => !!m && !m.private && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && typeof m.timestamp === 'string') &&
    (s.exportedMessageCount === undefined || (Number.isSafeInteger(s.exportedMessageCount) && s.exportedMessageCount >= 0 && s.exportedMessageCount <= s.messages.length));
}
