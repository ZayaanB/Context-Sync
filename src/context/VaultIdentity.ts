import { realpath, stat } from 'node:fs/promises';

export async function readVaultIdentity(folder: string): Promise<{ canonicalPath: string; identity: string }> {
  const canonicalPath = await realpath(folder);
  const info = await stat(canonicalPath, { bigint: true });
  if (!info.isDirectory()) throw new Error('The selected vault is not a directory.');
  if (info.birthtimeNs <= 0n) throw new Error('The filesystem could not verify the vault directory creation time.');
  return {
    canonicalPath,
    identity: JSON.stringify([canonicalPath, info.dev.toString(), info.ino.toString(), info.birthtimeNs.toString()]),
  };
}
