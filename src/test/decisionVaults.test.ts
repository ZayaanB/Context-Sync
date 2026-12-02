import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContextMarkdown } from '../context/markdownParsing';
import { BILLING_DEPLOYMENT, pilotVaults } from './fixtures/decisionVaults';

test('pilot notes remain readable through the baseline Markdown parser', () => {
  for (const vault of pilotVaults) {
    for (const file of vault.files) {
      const parsed = parseContextMarkdown(file.markdown, file.filename, new Date(0));
      assert.ok(parsed?.summary, `${vault.collection.id}/${file.filename}`);
      if (file.filename === 'release-policy.md') {
        assert.deepEqual(parsed.links, [`${BILLING_DEPLOYMENT.collectionId}:${BILLING_DEPLOYMENT.noteId}`]);
      }
    }
  }
});
