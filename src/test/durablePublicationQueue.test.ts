import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withWorkspaceLock } from '../chat/WorkspaceFiles';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { readVaultIdentity } from '../context/VaultIdentity';
import * as path from 'node:path';
import { test } from 'node:test';
import { DurablePublicationQueue } from '../chat/DurablePublicationQueue';
import { migrateLegacyPending, PENDING_SESSION_KEY } from '../chat/LegacyPublicationRecovery';
import { PendingExports } from '../chat/PendingExports';
import type { ApprovedPublication } from '../decisionContracts';
import type { ChatSession } from '../types';

class TestStorage {
  readonly data = new Map<string, unknown>();
  failPending = false;
  failReceipt = false;
  writeProbe?: () => Promise<void>;

  get<T>(key: string): T | undefined { return structuredClone(this.data.get(key)) as T | undefined; }
  keys(): readonly string[] { return [...this.data.keys()]; }

  async update(key: string, value: unknown): Promise<void> {
    if (Array.isArray(value)) {
      const status = value[0]?.state?.status;
      if (this.failPending && status === 'pending') throw new Error('Pending storage unavailable');
      if (this.failReceipt && status === 'published') throw new Error('Receipt storage unavailable');
      if (status === 'pending') await this.writeProbe?.();
    }
    this.data.set(key, structuredClone(value));
  }
}

async function approval(vaultPath: string, id = 'note-a'): Promise<ApprovedPublication> {
  return {
    jobId: id,
    note: { collectionId: 'repo-a', noteId: id },
    destination: { collectionId: 'repo-a', vaultPath, filename: `${id}.md` },
    approvedMarkdown: '# Approved résumé\n\nKeep this exact.\n',
    approvedAt: '2026-12-01T09:00:00Z',
    vaultIdentity: (await readVaultIdentity(vaultPath)).identity,
  };
}

test('a failed pending write leaves the vault untouched', async t => {
  const vaultPath = await mkdtemp(path.join(os.tmpdir(), 'context-sync-publish-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const store = new TestStorage();
  const queue = new DurablePublicationQueue(store);
  store.failPending = true;
  await assert.rejects(queue.enqueue(await approval(vaultPath)), /Pending storage unavailable/);
  assert.deepEqual(await readdir(vaultPath), []);
  assert.deepEqual(await queue.list(), []);
  store.failPending = false;
  assert.equal((await queue.enqueue(await approval(vaultPath))).state.status, 'published');
});

test('a restart after publish but before acknowledgment reuses exact bytes', async t => {
  const vaultPath = await mkdtemp(path.join(os.tmpdir(), 'context-sync-publish-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const store = new TestStorage();
  const queued = await approval(vaultPath);
  const dest = path.join(vaultPath, queued.destination.filename);
  store.writeProbe = async () => { assert.deepEqual(await readdir(vaultPath), []); };
  store.failReceipt = true;
  await assert.rejects(new DurablePublicationQueue(store).enqueue(queued), /Receipt storage unavailable/);
  assert.equal(await readFile(dest, 'utf8'), queued.approvedMarkdown);
  const original = await stat(dest);

  store.failReceipt = false;
  store.writeProbe = undefined;
  const restarted = new DurablePublicationQueue(store);
  assert.equal((await restarted.list())[0].state.status, 'pending');
  const recovered = await restarted.retry(queued.jobId);
  assert.equal(recovered.state.status, 'published');
  assert.equal((await stat(dest)).ino, original.ino);
  assert.deepEqual(await readdir(vaultPath), [queued.destination.filename]);

  const same = await restarted.enqueue({ ...queued, approvedAt: '2026-12-01T09:10:00Z' });
  assert.deepEqual(same, recovered);
  await assert.rejects(restarted.enqueue({ ...queued, approvedMarkdown: 'Different bytes' }), /different approved content/);
});

test('conflicts and unavailable directories do not block other publication jobs', async t => {
  const vaultPath = await mkdtemp(path.join(os.tmpdir(), 'context-sync-publish-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const queue = new DurablePublicationQueue(new TestStorage());
  const blocked = await approval(vaultPath);
  const dest = path.join(vaultPath, blocked.destination.filename);
  await writeFile(dest, 'Other author content');

  const unavailable = path.join(vaultPath, 'unavailable');
  await mkdir(unavailable);
  const queued = await approval(unavailable, 'note-b');
  await rename(unavailable, path.join(vaultPath, 'disconnected'));
  const independent = await approval(vaultPath, 'note-c');
  const [conflict, failed, published] = await Promise.all([
    queue.enqueue(blocked),
    queue.enqueue(queued),
    queue.enqueue(independent),
  ]);
  assert.equal(conflict.state.status, 'conflict');
  assert.equal(failed.state.status, 'failed');
  assert.equal(published.state.status, 'published');
  assert.equal(await readFile(dest, 'utf8'), 'Other author content');

  await queue.discard(blocked.jobId);
  assert.equal(await readFile(dest, 'utf8'), 'Other author content');
  await assert.rejects(queue.discard(published.approval.jobId), /receipt cannot be discarded/);
  assert.deepEqual((await queue.list()).map(job => job.approval.jobId).sort(), ['note-b', 'note-c']);
});

test('discard preserves the receipt if the pending job actually wrote its file', async t => {
  const vaultPath = await mkdtemp(path.join(os.tmpdir(), 'context-sync-publish-'));
  t.after(() => rm(vaultPath, { recursive: true, force: true }));
  const store = new TestStorage();
  const queued = await approval(vaultPath);
  store.failReceipt = true;
  await assert.rejects(new DurablePublicationQueue(store).enqueue(queued), /Receipt storage unavailable/);
  store.failReceipt = false;
  const restarted = new DurablePublicationQueue(store);
  await restarted.discard(queued.jobId);
  assert.equal((await restarted.list())[0].state.status, 'published');
});

test('migration preserves the newest workspace version and clears legacy state only after local persistence', async () => {
  const globalState = new TestStorage();
  const workspaceState = new TestStorage();
  const pending = new PendingExports(workspaceState);
  const legacy: ChatSession = {
    id: 'old-session',
    username: 'pilot',
    startedAt: '2026-12-01T09:00:00Z',
    messages: [{ role: 'user', content: 'Old prompt', timestamp: '2026-12-01T09:00:00Z' }],
  };
  await globalState.update(PENDING_SESSION_KEY, legacy);
  const destination = path.resolve('review-vault');

  await migrateLegacyPending(pending, globalState, async () => undefined);
  assert.deepEqual(globalState.get(PENDING_SESSION_KEY), legacy);
  assert.deepEqual(pending.list(), []);

  await pending.put({
    ...legacy,
    messages: [...legacy.messages, { role: 'assistant', content: 'Newer local reply', timestamp: legacy.startedAt }],
  }, destination);
  await migrateLegacyPending(pending, globalState, async () => { throw new Error('Unexpected destination prompt'); });
  await migrateLegacyPending(pending, globalState, async () => { throw new Error('Unexpected repeat prompt'); });

  assert.equal(globalState.get(PENDING_SESSION_KEY), undefined);
  const reloaded = new PendingExports(workspaceState);
  assert.equal(reloaded.list()[0].revision, 2);
  assert.equal(reloaded.list()[0].destination, destination);
});

test('a retry refuses a replacement directory until the destination is reapproved', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'context-sync-vault-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const detached = path.join(root, 'original');
  await mkdir(vault);
  const queued = await approval(vault);
  const store = new TestStorage();
  store.failReceipt = true;
  await assert.rejects(new DurablePublicationQueue(store).enqueue(queued), /Receipt storage unavailable/);
  await rename(vault, detached);
  await mkdir(vault);
  store.failReceipt = false;

  const restarted = new DurablePublicationQueue(store);
  const blocked = await restarted.retry(queued.jobId);
  assert.deepEqual(blocked.state, {
    status: 'conflict', message: 'The vault directory changed. Review and approve the destination before retrying.',
  });
  assert.deepEqual(await readdir(vault), []);
  assert.equal(await readFile(path.join(detached, queued.destination.filename), 'utf8'), queued.approvedMarkdown);

  const replacementApproval = { ...queued, vaultIdentity: (await readVaultIdentity(vault)).identity };
  await assert.rejects(restarted.enqueue(replacementApproval), /different approved content or destination/);
  assert.equal((await restarted.reauthorize(replacementApproval)).state.status, 'published');
  assert.equal(await readFile(path.join(vault, queued.destination.filename), 'utf8'), queued.approvedMarkdown);
});

test('upgrade compacts published receipts and retains jobs using the previous identity format for review', async t => {
  const vault = await mkdtemp(path.join(os.tmpdir(), 'context-sync-receipt-upgrade-'));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const store = new TestStorage();
  const published = await approval(vault, 'old-published');
  const queued = await approval(vault, 'old-queued');
  const legacy = [published, queued].map(({ vaultIdentity, ...approval }) => ({
    approval: { ...approval, vaultIdentity: JSON.stringify(JSON.parse(vaultIdentity).slice(0, 3)) },
    sha256: createHash('sha256').update(approval.approvedMarkdown).digest('hex'),
    state: approval.jobId === published.jobId ? { status: 'published', publishedAt: approval.approvedAt } : { status: 'pending' },
  }));
  const storageKey = 'contextSync.approvedPublications.v1';
  await store.update(storageKey, legacy);
  const upgraded = new DurablePublicationQueue(store);
  await upgraded.migrateReceipts();

  const persisted = store.get<typeof legacy>(storageKey)!;
  assert.equal(persisted[0].approval.approvedMarkdown, undefined);
  assert.equal(persisted[0].sha256, legacy[0].sha256);
  assert.deepEqual(persisted[0].state, legacy[0].state);
  assert.equal(persisted[1].approval.approvedMarkdown, queued.approvedMarkdown);

  const restarted = new DurablePublicationQueue(store);
  assert.equal((await restarted.retry(queued.jobId)).state.status, 'conflict');
  assert.deepEqual(await readdir(vault), []);
  assert.equal((await restarted.reauthorize(queued)).state.status, 'published');
  assert.equal(await readFile(path.join(vault, queued.destination.filename), 'utf8'), queued.approvedMarkdown);
  assert.ok(!(JSON.stringify(store.get(storageKey)).includes(queued.approvedMarkdown)));
  assert.equal((await restarted.retry(published.jobId)).state.status, 'published');
});

test('a recreated directory cannot reuse the approval identity even if its inode is recycled', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-recreated-vault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  await mkdir(vault);
  const queued = await approval(vault);
  const original = await stat(vault, { bigint: true });
  const store = new TestStorage();
  store.failReceipt = true;
  await assert.rejects(new DurablePublicationQueue(store).enqueue(queued), /Receipt storage unavailable/);
  await rm(path.join(vault, queued.destination.filename));

  // Some filesystems reuse the pathname's inode quickly. On others this still
  // exercises recreation at the exact same canonical path.
  for (let attempt = 0; attempt < 32; attempt++) {
    await rm(vault, { recursive: true });
    await mkdir(vault);
    if ((await stat(vault, { bigint: true })).ino === original.ino) break;
  }
  assert.notEqual((await stat(vault, { bigint: true })).birthtimeNs, original.birthtimeNs);
  assert.notEqual((await readVaultIdentity(vault)).identity, queued.vaultIdentity);
  store.failReceipt = false;
  assert.equal((await new DurablePublicationQueue(store).retry(queued.jobId)).state.status, 'conflict');
  assert.deepEqual(await readdir(vault), []);
});

test('failed legacy acknowledgment leaves the entry visible and retryable', async t => {
  const vault = await mkdtemp(path.join(os.tmpdir(), 'contextsync-legacy-discard-'));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const store = new TestStorage();
  let fail = false;
  const pendingStore = {
    keys: () => store.keys(), get: <T>(name: string) => store.get<T>(name),
    update: async (name: string, value: unknown) => {
      if (fail) throw new Error('Storage unavailable');
      await store.update(name, value);
    },
  };
  const startedAt = new Date().toISOString();
  const session: ChatSession = {
    id: 'legacy-discard', username: 'audit', startedAt,
    messages: [{ role: 'user', content: 'Pending legacy question', timestamp: startedAt }],
  };
  const pending = new PendingExports(pendingStore);
  await pending.put(session, vault);
  fail = true;
  await assert.rejects(pending.acknowledge(session.id, 1), /Storage unavailable/);
  assert.equal(pending.get(session.id)?.revision, 1);
  assert.equal(new PendingExports(pendingStore).get(session.id)?.revision, 1);
  fail = false;
  await pending.acknowledge(session.id, 1);
  assert.deepEqual(pending.list(), []);
  assert.deepEqual(new PendingExports(pendingStore).list(), []);
});

test('independent queue writers preserve each other’s jobs in both storage modes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-queue-writers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  await mkdir(vault);
  for (const fileBacked of [false, true]) {
    const firstStore = new TestStorage();
    const secondStore = fileBacked ? new TestStorage() : firstStore;
    const folder = fileBacked ? path.join(root, 'publications') : undefined;
    const queueA = new DurablePublicationQueue(firstStore, folder);
    const queueB = new DurablePublicationQueue(secondStore, folder);
    const first = await approval(vault, `blocked-${fileBacked}`);
    const second = await approval(vault, `published-${fileBacked}`);
    await writeFile(path.join(vault, first.destination.filename), 'Unrelated contents');
    const jobs = await Promise.all([queueA.enqueue(first), queueB.enqueue(second)]);
    assert.deepEqual(jobs.map(job => job.state.status), ['conflict', 'published']);
    const restarted = new DurablePublicationQueue(secondStore, folder);
    assert.deepEqual((await restarted.list()).map(job => job.approval.jobId).sort(), [first.jobId, second.jobId]);
  }
});

test('workspace file migration keeps a compact receipt and does not resurrect a discarded job', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-queue-file-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new TestStorage();
  const folder = path.join(root, 'publications');
  const published = await approval(root, 'published-old');
  const queued = await approval(root, 'queued-old');
  const imported = [published, queued].map(approval => ({
    approval, sha256: createHash('sha256').update(approval.approvedMarkdown).digest('hex'),
    state: approval === published ? { status: 'published', publishedAt: approval.approvedAt } : { status: 'pending' },
  }));
  const storageKey = 'contextSync.approvedPublications.v1';
  await store.update(storageKey, imported);
  const queue = new DurablePublicationQueue(store, folder);
  await queue.migrateReceipts();
  assert.equal(store.get(storageKey), undefined);
  const receiptFile = JSON.parse(await readFile(path.join(folder, 'published-old.json'), 'utf8'));
  assert.equal(receiptFile.approval.approvedMarkdown, undefined);
  assert.equal(receiptFile.sha256, imported[0].sha256);
  await queue.discard(queued.jobId);

  // A stale host can still have a pre-migration Memento snapshot.
  const stale = new TestStorage();
  await stale.update(storageKey, imported);
  const restarted = new DurablePublicationQueue(stale, folder);
  assert.deepEqual((await restarted.list()).map(job => job.approval.jobId), [published.jobId]);
  assert.equal(stale.get(storageKey), undefined);
});

test('a corrupt job file does not block healthy jobs or consume its legacy backup', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-queue-corrupt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'publications');
  await mkdir(folder);
  const broken = await approval(root, 'broken-old');
  const corrupted = path.join(folder, 'broken-old.json');
  await writeFile(corrupted, '{');
  const store = new TestStorage();
  const key = 'contextSync.approvedPublications.v1';
  await store.update(key, [{
    approval: broken, sha256: createHash('sha256').update(broken.approvedMarkdown).digest('hex'),
    state: { status: 'pending' },
  }]);
  const queue = new DurablePublicationQueue(store, folder);
  const healthy = await queue.enqueue(await approval(root, 'healthy'));
  assert.equal(healthy.state.status, 'published');
  assert.deepEqual((await queue.list()).map(job => job.approval.jobId), ['healthy']);
  assert.equal(await readFile(corrupted, 'utf8'), '{');
  assert.equal(store.get<{ approval: ApprovedPublication }[]>(key)?.[0].approval.approvedMarkdown, broken.approvedMarkdown);
});

test('legacy workspace recovery reloads before removing a conversation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-legacy-writers-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'legacy-recovery.json');
  const first = new PendingExports(new TestStorage(), file);
  const second = new PendingExports(new TestStorage(), file);
  const startedAt = new Date().toISOString();
  const conversation = (id: string): ChatSession => ({
    id, username: 'tester', startedAt,
    messages: [{ role: 'user', content: 'Draft', timestamp: startedAt }],
  });
  await Promise.all([first.put(conversation('first'), root), second.put(conversation('second'), root)]);
  await first.refresh();
  assert.equal(first.list().length, 2);
  await Promise.all([first.acknowledge('first', 1), second.acknowledge('second', 1)]);
  await first.refresh();
  assert.deepEqual(first.list(), []);
});

test('a retry in another process waits for the same job to finish being discarded', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-process-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const detached = path.join(root, 'detached');
  await mkdir(vault);
  const queued = await approval(vault, 'same-job');
  await rename(vault, detached);
  const folder = path.join(root, 'publications');
  const queue = new DurablePublicationQueue(new TestStorage(), folder);
  assert.equal((await queue.enqueue(queued)).state.status, 'failed');
  await rename(detached, vault);
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    if (children.some(child => child.exitCode === null && child.signalCode === null)) {
      await writeFile(path.join(root, 'release'), '').catch(() => undefined);
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    }
  });
  const launch = (action: string) => new Promise<void>((resolve, reject) => {
    const script = path.join(__dirname, 'fixtures', 'publicationWorker.js');
    const child = spawn(process.execPath, [script, root, action], { stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr || `Worker exited with ${code}`)));
  });
  const waitUntil = async (ready: () => Promise<boolean>) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await ready()) return;
      await delay(20);
    }
    assert.fail('Worker did not reach the expected lock state');
  };

  const discarding = launch('discard');
  void discarding.catch(() => undefined);
  await waitUntil(() => access(path.join(root, 'discard-locked')).then(() => true, () => false));
  const retrying = launch('retry');
  void retrying.catch(() => undefined);
  await waitUntil(async () => (await readdir(path.join(folder, 'locks', 'same-job'))).length === 2);
  assert.deepEqual(await readdir(vault), []);
  await writeFile(path.join(root, 'release'), '');
  await Promise.all([discarding, retrying]);
  assert.deepEqual(await queue.list(), []);
  assert.deepEqual(await readdir(vault), []);
});

test('a stale claim from a recycled PID does not block operations on Linux', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contextsync-lock-pid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stale = `${process.pid}-abc-${randomUUID()}`;
  await mkdir(path.join(root, stale, '1'), { recursive: true });
  await withWorkspaceLock(root, async () => {
    assert.ok(!(await readdir(root)).includes(stale));
  });
  assert.deepEqual(await readdir(root), []);
});
