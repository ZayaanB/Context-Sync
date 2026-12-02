# Reviewed decision contracts

Parts 2–4 can build against [the shared TypeScript contracts](../src/decisionContracts.ts). Part 1 defines the interchange format and fixtures. The current extension retains its existing runtime behavior.

## Markdown format v1

Use UTF-8 Markdown with flat frontmatter, compatible with the existing reader's `Summary` and `Key Decisions` sections. The following file belongs to the `repo-a` vault.

```markdown
---
schemaVersion: 1
id: deployment-v2
author: pilot-author
created: 2026-11-30T12:00:00Z
topic: "Storefront deployment"
sources: [{"kind":"pull-request","url":"https://example.com/acme/storefront/pull/42"}]
supersedes: {"collectionId":"repo-a","noteId":"deployment-v1"}
---

## Summary
Storefront deploys on Tuesdays.

## Key Decisions
- Deploy at 14:00 UTC on Tuesdays.

## Context Links
- [[engineering:release-policy]]
```

- IDs are case-sensitive and contain 1–64 ASCII letters, digits, underscores, or hyphens. Use a new note ID for each replacement. The filename is transport metadata and can differ from the note ID. A local vault mapping supplies the effective collection and repo scope. An on-disk declaration cannot override it.
- `author`, `created`, and a nonempty `topic` are required. Dates use UTC ISO 8601. Write the topic as a JSON string. `Summary` contains nonempty plain prose, and `Key Decisions` contains a single nonempty list item for the reviewed decision. Keep fields on one line when serializing. The reader should accept LF or CRLF and an optional UTF-8 BOM.
- `sources` is an optional single-line JSON array and defaults to empty. A pull request uses an HTTPS URL. A file uses a configured repo ID, a repo-relative path without traversal, and an optional one-based line number. Resolve and validate destinations before opening a link. `supersedes` is an optional single-line JSON object with the two `NoteRef` keys. The target must exist in the same configured collection. Missing targets, cycles, and competing replacements appear in Decision History for review and stay out of retrieval.
- Canonical context links use `[[collectionId:noteId]]`. The legacy format continues to use filename wikilinks, including headings or aliases supported by the existing graph. Resolve a legacy filename only when it is unambiguous in the eligible collections.
- Notes with no `schemaVersion` use the legacy parser. Use the full filename as the legacy note ID, scoped by collection. A declared unsupported or malformed version should surface as a skipped note. If the same reviewed ID appears twice in a collection with different content, report a conflict and exclude the ambiguous ID from normal retrieval pending resolution.

## Agent handoff

| Part | Contract and boundary |
| --- | --- |
| 2 · Preview | Use `DecisionDraft` for the editable preview. Validate the revised Markdown and destination before forming an `ApprovedPublication`. Approval snapshots the exact Markdown shown at review. |
| 3 · Durability | Implement `PublicationQueue`. Persist the approval, verified vault directory identity, and SHA-256 digest of its UTF-8 bytes before writing. Use the job ID for retries. The identity includes the canonical path, device, inode, and directory creation time. A changed directory or identity from an older build requires fresh approval in the preview. Keep only receipt metadata after publication. `discard` disposes of queued work and does not withdraw a shared note. |
| 4 · Scope | Derive `ScopedRetrievalRequest.eligibleCollectionIds` from local configuration for each request. Filter before ranking or graph traversal. `RankedDecisionResult` carries qualified note identity and graph provenance. |
| 5 · Citations | Track `FittedContextReference` for each note actually included in the fitted prompt. Resolve references only against eligible collections. |
| 6 · Sync health | Use `VaultHealth` to report whether the local vault has been scanned and is available. Publication state reports the local write. Measure teammate visibility at the receiver. |

Use [pilotVaults and pilotQuestions](../src/test/fixtures/decisionVaults.ts) to build a temporary fixture vault. The folder paths are relative fixture names. Repo A and repo B deliberately contain the same filename. The shared policy links to repo B, while the repo A question expects only repo A and shared policy. Add `storefrontSyncConflict` to repo A for the duplicate-ID conflict scenario. Existing synthetic retrieval fixtures remain in [scripts/retrieval-fixtures.cjs](../scripts/retrieval-fixtures.cjs).
