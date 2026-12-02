import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DurablePublicationQueue } from '../../chat/DurablePublicationQueue';
import { PublicationFiles } from '../../chat/PublicationFiles';

async function run() {
  const [root, action] = process.argv.slice(2);
  const folder = path.join(root, 'publications');
  const jobId = 'same-job';
  if (action === 'discard') {
    const files = new PublicationFiles(folder);
    await files.lock(jobId, async () => {
      await writeFile(path.join(root, 'discard-locked'), '');
      for (let i = 0; i < 300; i++) {
        const released = await access(path.join(root, 'release')).then(() => true, () => false);
        if (released) {
          await files.update(jobId, undefined, false);
          return;
        }
        await delay(20);
      }
      throw new Error('No test release signal');
    });
    return;
  }
  const queue = new DurablePublicationQueue({ get: () => undefined, update: async () => {} }, folder);
  await assert.rejects(queue.retry(jobId), /Publication job not found/);
}

void run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
