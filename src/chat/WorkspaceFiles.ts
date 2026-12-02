import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { link, mkdir, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

export function fileErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export async function writeWorkspaceJson(destination: string, value: unknown, create = false): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  const staging = `${destination}.${randomUUID()}.tmp`;
  const file = await open(staging, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(value));
      await file.sync();
    } finally {
      await file.close();
    }
    if (create) await link(staging, destination);
    else await rename(staging, destination);
  } finally {
    await unlink(staging).catch(() => undefined);
  }
}

const CONTENDER = /^([1-9]\d*)-([a-f0-9]+|unknown)-[a-f0-9-]{36}$/;

const runFile = promisify(execFile);
const bootId = process.platform === 'linux'
  ? readFile('/proc/sys/kernel/random/boot_id', 'utf8').then(value => /^[a-f0-9-]{36}$/.test(value.trim()) ? value.trim().replace(/-/g, '') : undefined).catch(() => undefined)
  : Promise.resolve(undefined);

async function processIdentity(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const boot = await bootId;
      if (!boot) return undefined;
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      // Field 22 is the process start time in clock ticks since boot.
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      return /^\d+$/.test(start) ? boot + start : undefined;
    }
    const timeout = 2000;
    const result = process.platform === 'win32'
      ? await runFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks`],
        { timeout, windowsHide: true })
      : process.platform === 'darwin'
        ? await runFile('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { timeout, env: { ...process.env, LC_ALL: 'C' } })
        : undefined;
    if (result?.stdout.trim()) return createHash('sha256').update(result.stdout.trim()).digest('hex');
  } catch {
    // An unavailable probe leaves PID liveness as a conservative fallback.
  }
  return undefined;
}

const ownIdentity = processIdentity(process.pid);

async function directoryEntries(folder: string): Promise<string[] | undefined> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (fileErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function isAlive(pid: number, claimed: string): Promise<boolean> {
  try {
    process.kill(pid, 0);
    const current = await processIdentity(pid);
    return claimed === 'unknown' || current === undefined || current === claimed;
  } catch (error) {
    if (fileErrorCode(error) === 'ESRCH') return false;
    if (fileErrorCode(error) === 'EPERM') return true;
    throw error;
  }
}

// Lamport's bakery algorithm. Each contender first announces that it is
// choosing a ticket, then publishes its ticket with an atomic directory entry.
// A process never releases another live process's claim.
export async function withWorkspaceLock<T>(folder: string, work: () => Promise<T>): Promise<T> {
  await mkdir(folder, { recursive: true });
  const name = `${process.pid}-${await ownIdentity ?? 'unknown'}-${randomUUID()}`;
  const claim = path.join(folder, name);
  await mkdir(claim);
  try {
    const contenders = async () => (await readdir(folder)).flatMap(other => {
      const match = CONTENDER.exec(other);
      return match && other !== name && Number(match[1]) <= 2_147_483_647
        ? [{ name: other, pid: Number(match[1]), identity: match[2] }] : [];
    });
    const ticketFor = async (other: string) => {
      const files = await directoryEntries(path.join(folder, other));
      if (!files) return undefined;
      const ticket = files.find(entry => /^[1-9]\d*$/.test(entry));
      return ticket ? BigInt(ticket) : 0n;
    };
    let ticket = 1n;
    for (const other of await contenders()) {
      if (!await isAlive(other.pid, other.identity)) {
        await rm(path.join(folder, other.name), { recursive: true, force: true });
        continue;
      }
      const otherTicket = await ticketFor(other.name);
      if (otherTicket !== undefined && otherTicket >= ticket) ticket = otherTicket + 1n;
    }
    await mkdir(path.join(claim, ticket.toString()));

    const deadline = performance.now() + 30_000;
    for (const other of await contenders()) {
      while (await isAlive(other.pid, other.identity)) {
        const otherTicket = await ticketFor(other.name);
        if (otherTicket === undefined || otherTicket > ticket ||
            (otherTicket === ticket && other.name > name)) break;
        if (performance.now() >= deadline) throw new Error('ContextSync recovery is busy in another window. Try again.');
        await delay(25);
      }
    }
    return await work();
  } finally {
    await rm(claim, { recursive: true, force: true });
  }
}
