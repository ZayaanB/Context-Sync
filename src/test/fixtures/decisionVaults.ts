import {
  DECISION_NOTE_SCHEMA_VERSION, DecisionSource, NoteRef, VaultCollection,
} from '../../decisionContracts';

interface FixtureFile {
  readonly filename: string;
  readonly markdown: string;
}

interface FixtureVault {
  readonly collection: VaultCollection;
  readonly files: readonly FixtureFile[];
}

function reviewed(
  filename: string,
  noteId: string,
  topic: string,
  summary: string,
  decision: string,
  options: {
    supersedes?: NoteRef;
    links?: readonly NoteRef[];
    sources?: readonly DecisionSource[];
  } = {},
): FixtureFile {
  return {
    filename,
    markdown: [
      '---',
      `schemaVersion: ${DECISION_NOTE_SCHEMA_VERSION}`,
      `id: ${noteId}`,
      'author: pilot-author',
      'created: 2026-11-30T12:00:00Z',
      `topic: ${JSON.stringify(topic)}`,
      `sources: ${JSON.stringify(options.sources ?? [])}`,
      ...(options.supersedes ? [`supersedes: ${JSON.stringify(options.supersedes)}`] : []),
      '---',
      '',
      '## Summary',
      summary,
      '',
      '## Key Decisions',
      `- ${decision}`,
      '',
      ...(options.links?.length ? [
        '## Context Links',
        ...options.links.map(ref => `- [[${ref.collectionId}:${ref.noteId}]]`),
        '',
      ] : []),
    ].join('\n'),
  };
}

export const STOREFRONT_DEPLOYMENT_V1 = { collectionId: 'repo-a', noteId: 'deployment-v1' };
export const STOREFRONT_DEPLOYMENT_V2 = { collectionId: 'repo-a', noteId: 'deployment-v2' };
export const BILLING_DEPLOYMENT = { collectionId: 'repo-b', noteId: 'billing-deployment' };
export const SHARED_POLICY = { collectionId: 'engineering', noteId: 'release-policy' };

export const pilotVaults: readonly FixtureVault[] = [
  {
    collection: { id: 'repo-a', scope: { kind: 'repo', repoId: 'acme/storefront' }, folderPath: 'repo-a' },
    files: [
      reviewed('deployment.md', STOREFRONT_DEPLOYMENT_V1.noteId, 'Storefront deployment', 'Storefront deploys overnight.', 'Deploy at midnight.'),
      reviewed('deployment-v2.md', STOREFRONT_DEPLOYMENT_V2.noteId, 'Storefront deployment', 'Storefront deploys on Tuesdays.', 'Deploy at 14:00 UTC on Tuesdays.', {
        supersedes: STOREFRONT_DEPLOYMENT_V1,
        links: [SHARED_POLICY],
        sources: [{ kind: 'pull-request', url: 'https://example.com/acme/storefront/pull/42' }],
      }),
      {
        filename: 'legacy-cache.md',
        markdown: [
          '---', 'id: legacy-session', 'author: pilot-author', 'topic: Cache TTL',
          'tags: [cache, ttl]', '---', '', '## Summary', 'The cache TTL is five minutes.',
          '', '## Related Conversations', '- [[deployment.md]]', '',
        ].join('\n'),
      },
    ],
  },
  {
    collection: { id: 'repo-b', scope: { kind: 'repo', repoId: 'acme/billing' }, folderPath: 'repo-b' },
    files: [
      reviewed('deployment.md', BILLING_DEPLOYMENT.noteId, 'Billing deployment', 'Billing uses a dedicated deployment window.', 'Deploy at 18:00 UTC on Thursdays.'),
    ],
  },
  {
    collection: { id: 'engineering', scope: { kind: 'shared' }, folderPath: 'engineering' },
    files: [
      reviewed('release-policy.md', SHARED_POLICY.noteId, 'Engineering release policy', 'Production releases require a reviewer.', 'Record reviewer approval before release.', {
        links: [BILLING_DEPLOYMENT],
      }),
    ],
  },
];

export const storefrontSyncConflict = reviewed(
  'deployment-v2-conflict.md',
  STOREFRONT_DEPLOYMENT_V2.noteId,
  'Storefront deployment',
  'A sync conflict changed the window.',
  'Deploy at 09:00 UTC on Fridays.',
  { supersedes: STOREFRONT_DEPLOYMENT_V1 },
);

export const pilotQuestions = {
  currentDecision: {
    query: 'When does storefront deploy and what release policy applies?',
    expectedSources: [STOREFRONT_DEPLOYMENT_V2, SHARED_POLICY],
    expectedFacts: ['Deploy at 14:00 UTC on Tuesdays.', 'Record reviewer approval before release.'],
  },
  noAnswer: {
    query: 'Who approved the mobile accessibility budget?',
    expectedSources: [],
    expectedFacts: [],
  },
};
