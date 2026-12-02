import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import type { Memento } from 'vscode';
import { PublicationFiles } from './PublicationFiles';
import { readVaultIdentity } from '../context/VaultIdentity';
import type { ApprovedPublication, PublicationJob, PublicationMetadata, PublicationQueue, PublicationState } from '../decisionContracts';

const STORAGE_KEY = 'contextSync.approvedPublications.v1';
const MAX_MARKDOWN_BYTES = 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FILENAME_PATTERN = /^[A-Za-z0-9_-]{1,128}\.md$/;

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function hasMetadata(value: unknown): value is PublicationMetadata {
  if (!value || typeof value !== 'object') return false;
  const { jobId, note, destination, approvedAt } = value as Partial<PublicationMetadata>;
  return typeof jobId === 'string' && JOB_ID_PATTERN.test(jobId) &&
    !!note && typeof note.noteId === 'string' && ID_PATTERN.test(note.noteId) &&
    typeof note.collectionId === 'string' && ID_PATTERN.test(note.collectionId) &&
    !!destination && note.collectionId === destination.collectionId &&
    typeof destination.vaultPath === 'string' && path.isAbsolute(destination.vaultPath) &&
    !destination.vaultPath.includes('\0') && typeof destination.filename === 'string' &&
    FILENAME_PATTERN.test(destination.filename) && isTimestamp(approvedAt);
}

function isMarkdown(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= MAX_MARKDOWN_BYTES;
}

function metadata({ jobId, note, destination, approvedAt }: PublicationMetadata): PublicationMetadata {
  return { jobId, note, destination, approvedAt };
}

function digest(markdown: string): string {
  return createHash('sha256').update(markdown, 'utf8').digest('hex');
}

function isState(value: unknown): value is PublicationState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<PublicationState>;
  switch (state.status) {
    case 'pending': return true;
    case 'failed':
    case 'conflict': return typeof state.message === 'string';
    case 'published': return isTimestamp(state.publishedAt);
    default: return false;
  }
}

function restoreJob(value: unknown): PublicationJob | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { approval, sha256, state } = value as Partial<PublicationJob>;
  if (!hasMetadata(approval) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) || !isState(state)) return undefined;
  if (state.status === 'published') return { approval: metadata(approval), sha256, state };
  if (!isMarkdown(approval.approvedMarkdown) || sha256 !== digest(approval.approvedMarkdown)) return undefined;
  return { approval, sha256, state };
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function sameNote(a: PublicationMetadata, b: PublicationMetadata): boolean {
  return a.note.collectionId === b.note.collectionId && a.note.noteId === b.note.noteId;
}

function assertCurrentJob(jobs: ReadonlyMap<string, PublicationJob>, job: PublicationJob): void {
  if (JSON.stringify(jobs.get(job.approval.jobId)) !== JSON.stringify(job)) {
    throw new Error('This publication changed while it was being processed. Reopen recovery to see its current state.');
  }
}

class PublicationConflict extends Error {}

async function verifiedPath(approval: PublicationJob['approval']): Promise<string> {
  if (!approval.vaultIdentity) {
    throw new PublicationConflict('The original directory identity was not recorded. Review and approve the destination before retrying.');
  }
  const vault = await readVaultIdentity(approval.destination.vaultPath);
  if (vault.identity !== approval.vaultIdentity) {
    throw new PublicationConflict('The vault directory changed. Review and approve the destination before retrying.');
  }
  return path.join(vault.canonicalPath, approval.destination.filename);
}

// Read at most the approved byte count plus one byte. A link, directory, or
// different file already at the target must not be overwritten.
async function existingPublication(target: string, expected: Buffer): Promise<'missing' | 'matching' | 'different'> {
  try {
    const stats = await lstat(target);
    if (!stats.isFile() || stats.size !== expected.length) return 'different';
    const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await file.stat()).isFile()) return 'different';
      const data = Buffer.alloc(expected.length + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return data.subarray(0, offset).equals(expected) ? 'matching' : 'different';
    } finally {
      await file.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'missing';
    if (errorCode(error) === 'ELOOP') return 'different';
    throw error;
  }
}

async function writePublication(job: PublicationJob): Promise<void> {
  const target = await verifiedPath(job.approval);
  const bytes = Buffer.from(job.approval.approvedMarkdown!, 'utf8');
  const existing = await existingPublication(target, bytes);
  if (existing === 'matching') {
    await verifiedPath(job.approval);
    return;
  }
  if (existing === 'different') throw new PublicationConflict('A different file already exists at the approved destination.');

  const stagingPath = `${target}.${randomBytes(8).toString('hex')}.tmp`;
  const staging = await open(stagingPath, 'wx');
  try {
    try {
      await verifiedPath(job.approval);
      await staging.writeFile(bytes);
      await staging.sync();
    } finally {
      await staging.close();
    }

    try {
      // A same-directory hard link publishes the complete file atomically.
      // Unlike rename, link fails if another writer claimed the filename.
      await verifiedPath(job.approval);
      await link(stagingPath, target);
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      await verifiedPath(job.approval);
      if (await existingPublication(target, bytes) !== 'matching') {
        throw new PublicationConflict('A different file claimed the approved destination.');
      }
    }
  } finally {
    await unlink(stagingPath).catch(() => undefined);
  }
}

// Queue instances in an extension host share the storage transaction and per-job
// ordering. Each transaction starts from the store's latest snapshot.
let storageWrites: Promise<unknown> = Promise.resolve();
const activeJobs = new Map<string, Promise<unknown>>();
type PublicationMemento = Pick<Memento, 'get' | 'update'>;
const failedMementoWrites = new WeakMap<PublicationMemento, { previous: unknown }>();

function serializeStorage<T>(work: () => Promise<T>): Promise<T> {
  const result = storageWrites.then(work);
  storageWrites = result.catch(() => undefined);
  return result;
}

export class DurablePublicationQueue implements PublicationQueue {
  private readonly _files?: PublicationFiles;

  constructor(private readonly _store: PublicationMemento, storageFolder?: string) {
    if (storageFolder) this._files = new PublicationFiles(storageFolder);
  }

  private _readMemento(): unknown {
    const failed = failedMementoWrites.get(this._store);
    return failed ? failed.previous : this._store.get(STORAGE_KEY);
  }

  private async _writeMemento(value: unknown): Promise<void> {
    const previous = structuredClone(this._readMemento());
    try {
      await this._store.update(STORAGE_KEY, value);
      failedMementoWrites.delete(this._store);
    } catch (error) {
      // VS Code may update its readable cache before a storage write completes.
      failedMementoWrites.set(this._store, { previous });
      throw error;
    }
  }

  private _restoreJobs(stored: unknown) {
    const jobs = new Map<string, PublicationJob>();
    let hasLegacyReceipts = false;
    if (Array.isArray(stored)) {
      for (const entry of stored) {
        const job = restoreJob(entry);
        if (!job) continue;
        if (job.state.status === 'published' && Object.prototype.hasOwnProperty.call(entry.approval, 'approvedMarkdown')) {
          hasLegacyReceipts = true;
        }
        jobs.set(job.approval.jobId, structuredClone(job));
      }
    }
    return { jobs, hasLegacyReceipts };
  }

  private async _readJobs() {
    if (this._files) return this._restoreJobs(await this._files.read()).jobs;
    return this._restoreJobs(this._readMemento()).jobs;
  }

  private async _migrateReceipts(): Promise<void> {
    const stored = this._readMemento();
    const { jobs, hasLegacyReceipts } = this._restoreJobs(stored);
    if (this._files) {
      if (stored === undefined) return;
      const remaining: PublicationJob[] = [];
      for (const job of jobs.values()) {
        try {
          await this._files.import(job, record => restoreJob(record) !== undefined);
        } catch {
          remaining.push(job);
          console.warn(`ContextSync: Kept legacy recovery data for publication ${job.approval.jobId}.`);
        }
      }
      // Existing files and discard markers take precedence over the legacy copy.
      if (!remaining.length || remaining.length !== jobs.size || hasLegacyReceipts) {
        await this._writeMemento(remaining.length ? remaining : undefined);
      }
    } else if (hasLegacyReceipts) {
      await this._writeMemento([...jobs.values()]);
    }
  }

  public migrateReceipts(): Promise<void> {
    return serializeStorage(() => this._migrateReceipts());
  }

  public async list(): Promise<readonly PublicationJob[]> {
    return serializeStorage(async () => {
      if (this._files) await this._migrateReceipts();
      return [...(await this._readJobs()).values()];
    });
  }

  public enqueue(approval: ApprovedPublication): Promise<PublicationJob> {
    return this._approve(approval, false);
  }

  public reauthorize(approval: ApprovedPublication): Promise<PublicationJob> {
    return this._approve(approval, true);
  }

  private async _approve(approval: ApprovedPublication, reauthorize: boolean): Promise<PublicationJob> {
    if (!hasMetadata(approval) || !isMarkdown(approval.approvedMarkdown) ||
        typeof approval.vaultIdentity !== 'string' || !approval.vaultIdentity.length) throw new Error('Invalid approved publication.');
    const snapshot = structuredClone(approval);
    const sha256 = digest(snapshot.approvedMarkdown);
    return this._serializeJob(snapshot.jobId, async () => {
      const job = await this._updateJobs(jobs => {
        const existing = jobs.get(snapshot.jobId);
        if (reauthorize && (!existing || existing.state.status === 'published' ||
            !sameNote(existing.approval, snapshot) || existing.approval.destination.filename !== snapshot.destination.filename)) {
          throw new Error('This queued note is no longer available for destination review.');
        }
        if (existing && !reauthorize) {
          if (!sameNote(existing.approval, snapshot) || existing.approval.destination.vaultPath !== snapshot.destination.vaultPath ||
              existing.approval.destination.filename !== snapshot.destination.filename || existing.sha256 !== sha256 ||
              (existing.state.status !== 'published' && existing.approval.vaultIdentity !== snapshot.vaultIdentity)) {
            throw new Error('This publication job already exists with different approved content or destination.');
          }
          return existing;
        }
        if (!existing && [...jobs.values()].some(job => sameNote(job.approval, snapshot))) {
          throw new Error('This note already has a publication job or receipt.');
        }
        const pending: PublicationJob = { approval: snapshot, sha256, state: { status: 'pending' } };
        jobs.set(snapshot.jobId, pending);
        return pending;
      });
      return this._publish(job);
    });
  }

  public retry(jobId: string): Promise<PublicationJob> {
    return this._serializeJob(jobId, async () => {
      const job = (await this.list()).find(entry => entry.approval.jobId === jobId);
      if (!job) throw new Error('Publication job not found.');
      return this._publish(job);
    });
  }

  public discard(jobId: string): Promise<void> {
    return this._serializeJob(jobId, async () => {
      const job = (await this.list()).find(entry => entry.approval.jobId === jobId);
      if (!job) return;
      if (job.state.status === 'published') throw new Error('A published receipt cannot be discarded.');
      // A missing or changed directory cannot establish that publication succeeded.
      const target = await verifiedPath(job.approval).catch(() => undefined);
      const existing = target && await existingPublication(target, Buffer.from(job.approval.approvedMarkdown!, 'utf8'));
      if (existing === 'matching') {
        await this._saveReceipt(job);
      } else {
        await this._updateJobs(jobs => {
          assertCurrentJob(jobs, job);
          jobs.delete(jobId);
        });
      }
    });
  }

  private async _publish(job: PublicationJob): Promise<PublicationJob> {
    if (job.state.status === 'published') return structuredClone(job);
    try {
      await writePublication(job);
    } catch (error) {
      const status = error instanceof PublicationConflict ? 'conflict' : 'failed';
      const message = error instanceof Error ? error.message : String(error);
      return this._saveState(job, { status, message });
    }
    // A state-write failure here leaves the pending job durable. Retry sees
    // the exact existing file and records the receipt without rewriting it.
    return this._saveReceipt(job);
  }

  private _saveReceipt(job: PublicationJob): Promise<PublicationJob> {
    return this._saveState(job, { status: 'published', publishedAt: new Date().toISOString() });
  }

  private async _saveState(job: PublicationJob, state: PublicationState): Promise<PublicationJob> {
    const updated = { ...job, approval: state.status === 'published' ? metadata(job.approval) : job.approval, state };
    await this._updateJobs(jobs => {
      assertCurrentJob(jobs, job);
      jobs.set(job.approval.jobId, updated);
    });
    return structuredClone(updated);
  }

  private _updateJobs<T>(update: (jobs: Map<string, PublicationJob>) => T): Promise<T> {
    return serializeStorage(async () => {
      if (this._files) await this._migrateReceipts();
      const before = await this._readJobs();
      const jobs = new Map(before);
      const value = update(jobs);
      if (this._files) {
        for (const [id, job] of before) {
          if (jobs.get(id) !== job) await this._files.update(id, jobs.get(id), false);
        }
        for (const [id, job] of jobs) {
          if (!before.has(id)) await this._files.update(id, job, true);
        }
      } else {
        await this._writeMemento([...jobs.values()]);
      }
      return value;
    });
  }

  private _serializeJob<T>(id: string, run: () => Promise<T>): Promise<T> {
    const execute = () => this._files ? this._files.lock(id, run) : run();
    const result = (activeJobs.get(id) ?? Promise.resolve()).then(execute, execute);
    activeJobs.set(id, result);
    const cleanup = () => { if (activeJobs.get(id) === result) activeJobs.delete(id); };
    void result.then(cleanup, cleanup);
    return result;
  }
}
