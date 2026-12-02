import { readFile, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import type { PublicationJob } from '../decisionContracts';
import { fileErrorCode, withWorkspaceLock, writeWorkspaceJson } from './WorkspaceFiles';

const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class PublicationFiles {
  constructor(private readonly _folder: string) {}

  private _path(id: string): string {
    if (!JOB_ID.test(id)) throw new Error('Invalid publication record ID.');
    return path.join(this._folder, `${id}.json`);
  }

  private async _readRecord(id: string): Promise<PublicationJob | { discarded: true }> {
    const record: unknown = JSON.parse(await readFile(this._path(id), 'utf8'));
    if (record && typeof record === 'object') {
      if ('discarded' in record && record.discarded === true) return { discarded: true };
      const job = record as Partial<PublicationJob>;
      if (job.approval?.jobId === id) return job as PublicationJob;
    }
    throw new Error('Invalid publication record.');
  }

  public async read(): Promise<unknown[]> {
    let files: string[];
    try {
      files = await readdir(this._folder);
    } catch (error) {
      if (fileErrorCode(error) === 'ENOENT') return [];
      throw error;
    }
    const records: unknown[] = [];
    for (const file of files) {
      const id = file.endsWith('.json') ? file.slice(0, -5) : '';
      if (!JOB_ID.test(id)) continue;
      try {
        records.push(await this._readRecord(id));
      } catch (error) {
        if (fileErrorCode(error) !== 'ENOENT') console.warn(`ContextSync: Could not read publication record ${file}.`);
      }
    }
    return records;
  }

  public lock<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (!JOB_ID.test(id)) throw new Error('Invalid publication record ID.');
    return withWorkspaceLock(path.join(this._folder, 'locks', id), work);
  }

  public update(id: string, job: PublicationJob | undefined, create: boolean): Promise<void> {
    return writeWorkspaceJson(this._path(id), job ?? { discarded: true }, create);
  }

  public async import(job: PublicationJob, validJob: (record: unknown) => boolean): Promise<void> {
    const id = job.approval.jobId;
    try {
      await this.update(id, job, true);
    } catch (error) {
      if (fileErrorCode(error) !== 'EEXIST') throw error;
      // Preserve the legacy source if the destination file cannot be verified.
      const current = await this._readRecord(id);
      if (!('discarded' in current) && !validJob(current)) throw new Error('Invalid destination record.');
    }
  }
}
