# ContextSync

ContextSync helps VS Code teams turn useful AI conversations into reviewed engineering decisions. Draft a note in the Context Sync panel, edit the Markdown, and approve the destination before publishing. A folder sync client such as OneDrive can deliver the note to teammates. The panel and `@contextsync` retrieve relevant notes from the current repo and selected shared collections.

[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ZayaanBhanwadia.context-sync)

## Setup

### 1. Install dependencies
```bash
npm install
npm run compile
```

### 2. Configure settings (VS Code Settings → search "ContextSync")

| Setting | Description | Example |
|---|---|---|
| `contextSync.syncFolder` | Single-vault fallback | `/Users/zayaan/OneDrive/team-context` |
| `contextSync.repoVaults` | Local vault mappings for repositories | See the example below |
| `contextSync.sharedVaults` | Explicitly enabled cross-repo collections | See the example below |
| `contextSync.username` | Your display name for chat and decision notes | `zayaan` |
| `contextSync.maxContextFiles` | Max relevant context files injected per request | `5` |
| `contextSync.retrievalMode` | `lexical` (default) or `hybrid` with weighted graph traversal | `"hybrid"` |
| `contextSync.maxContextBytes` | Shared context block limit in UTF-8 bytes; model token checks remain separate | `4096` |
| `contextSync.maxGraphDistance` | Maximum weighted query-to-note distance in hybrid mode; `0` disables expansion | `4` |
| `contextSync.maxGraphNodes` | Maximum settled nodes per hybrid search; edge scans also have a hard bound | `200` |
| `contextSync.maxInputTokens` | Conservative input budget for direct API models; lower for smaller models | `12000` |
| `contextSync.anthropicModels` | Anthropic models shown once a key is stored | `["claude-sonnet-4-5"]` |
| `contextSync.openaiModels` | OpenAI models shown once a key is stored | `["gpt-4o"]` |

Configure vaults in **User Settings** on each machine. Folder permissions govern who can access the files. The extension filters which vaults it reads for each repo.

```json
{
  "contextSync.repoVaults": [
    {"id": "storefront", "repoId": "github.com/acme/storefront", "folderPath": "/Users/alice/OneDrive/storefront"}
  ],
  "contextSync.sharedVaults": [
    {"id": "engineering", "folderPath": "/Users/alice/OneDrive/engineering", "enabled": true}
  ]
}
```

The repo ID comes from the Git origin in `host/owner/repo` form. Use **ContextSync: Select Repository** if Context Sync cannot infer the repo from the current editor or workspace. An existing user-level `syncFolder` is used when both collection lists are empty.

### 3. Choose your AI provider

ContextSync talks to models three ways — use any or all:

| Provider | How |
|---|---|
| **GitHub Copilot** | Just sign in — all Copilot models (including its Claude/GPT models) appear in the model picker |
| **Claude (Anthropic API)** | Run **ContextSync: Set Anthropic API Key** from the command palette and paste your key |
| **ChatGPT (OpenAI API)** | Run **ContextSync: Set OpenAI API Key** and paste your key |
| **Other LM providers** | Any extension that registers models with VS Code's Language Model API shows up automatically |

API keys are stored in your OS keychain via VS Code SecretStorage — never in
settings files. Run the same command and submit an empty input to clear a key.
Edit `contextSync.anthropicModels` / `contextSync.openaiModels` to change which
model IDs appear in the picker.

### 4. Open the chat
Run **ContextSync: Open Chat** from the command palette (`Ctrl+Shift+P`),
or type `@contextsync` in GitHub Copilot chat (the `@contextsync` participant
requires Copilot since it runs inside Copilot Chat).

---

### 5. Review and publish a decision

In the panel, select **Create Draft** after a conversation and choose a destination if multiple vaults are available. Drafting sends recent conversation text to the selected model. Review the note and destination, edit the Markdown if needed, then select **Publish**. The extension queues the exact approved text and writes it to the vault. One unpublished draft is kept in the open panel until you discard it, close the panel, or change sessions. A local save confirms the file was written on your machine. Check the receiving machine to confirm delivery.

**Privacy mode** starts a fresh session and cancels in-flight work. Private chat is excluded from local history and draft generation. Chat still calls the selected model provider, and relevant notes from eligible vaults can be included in that request.

Use **ContextSync: Recover Pending Exports** to retry or discard an approved queued publication. Retries keep the approved text and verify the original vault directory identity. If a directory was replaced or a job uses an older identity format, select **Review destination** to preview the queued text and explicitly approve the current vault. Successful receipts retain the note ID, destination, hash, and timestamps. A workspace keeps independent job records in VS Code’s local workspace storage. Older records are imported on upgrade. Windows sharing the same local workspace storage coordinate writes for the same job and refresh legacy records before changing them. The vault filesystem must support same-directory hard links for atomic publication. Legacy pending conversations can be reviewed or discarded. A conversation without a complete exchange can be discarded directly. If a recovery entry has no recorded destination, choose the original vault. Add that vault to your configured collections if it is missing.

Vault paths refer to the machine running the local extension host. The extension uses the selected VS Code model's token counter when available and a conservative UTF-8 budget for direct API requests. The **↻ Models** button refreshes model discovery.

## Check vault sync

The panel's vault status lists the last successful local scan for each eligible collection. **Saved locally** confirms an approved note reached its destination. **Indexed locally** confirms Context Sync scanned that collection. **Vault unavailable** indicates the folder could not be reached or indexed and is excluded from retrieval.

Context Sync checks folder availability about every 30 seconds and rebuilds an index when it detects that a vault has returned. Use **ContextSync: Sync Now** to reconcile missed file changes immediately. Unreadable sync placeholders stay out of search until their Markdown becomes readable. Confirm delivery at the receiver when testing shared-folder sync.

## Replace or withdraw a decision

Open **ContextSync: Decision History** from the panel or Command Palette to browse current, superseded, and unresolved notes. Reviewers can open the vault note and follow available repository file or pull request references.

To replace a decision, create a fresh draft for the same collection. Add its predecessor to the draft frontmatter, for example `supersedes: {"collectionId":"storefront","noteId":"deployment-v1"}`, and publish. The original stays in history and the replacement becomes searchable. If the original has yet to sync, the replacement waits in history. Competing replacements are excluded along with the disputed decision until a vault maintainer resolves the conflict.

To withdraw a decision, remove its Markdown file from the shared vault or move it outside the indexed folder. Withdrawing a replacement can bring its predecessor back into search. To retire the entire decision, move all revisions outside the indexed folder. Run **Sync Now** on a receiving machine to verify the updated index after the folder syncs.

Both chat surfaces attach clickable vault notes for the context that survived the model input budget. The panel labels reviewed decisions and legacy summaries. When the indexed decision set changes, older replies stay visible in chat and their content stays out of new model requests.

## Context retrieval

Lexical mode ranks cached notes by distinct keyword overlap in tags, topics,
summaries, and decisions, breaking ties by modification time and then filename.
It injects matching facts with source names and returns no shared context when
nothing matches. It remains the default.

Enable hybrid retrieval in Settings:

```json
{
  "contextSync.retrievalMode": "hybrid"
}
```

Hybrid mode combines lexical ranking with multi-source Dijkstra shortest-path
search over explicit `[[wikilinks]]`. Links work in both directions, including
backlinks. Links resolve within eligible collections. Reviewed notes can link by collection and note ID, such as `[[engineering:release-policy]]`. Legacy filename links can include headings or aliases and resolve when the target is unambiguous in scope.

Each link costs `2 - Jaccard(tagsA, tagsB)`, so strongly overlapping tags cost
less, with costs between 1 and 2. Up to three lexical seeds receive query-edge
costs of `1 - score / bestScore`. Dijkstra finds minimum cumulative costs from
that virtual query source. Selection tries the strongest lexical match first, and at most
two linked supporting notes may use up to half the file slots. Remaining slots
use lexical results. Graph results include their route (`via`) and distance.

Default traversal limits are weighted distance 4, 200 settled nodes, and 4,000
scanned edges. A manually edited note contributes at most its first 64 link
entries. The graph index is built lazily and invalidated on cache changes;
search bounds do not limit the one-time cost of indexing the loaded vault.
Only settled shortest paths are returned when a traversal limit is reached.

Both modes respect the file cap and UTF-8 byte cap, keeping complete JSON records
and passages. Fields or notes that cannot fit may be omitted. The model adapter
then checks its input budget separately. The byte limit is not an exact token
count, and shortest paths do not guarantee token savings or better answers.

Hybrid mode can recover linked facts that do not repeat the query's words, but
irrelevant or obsolete links can displace useful lexical matches. Keep lexical
mode unless the vault's links are useful for the questions being asked. Treat
all retrieved content as untrusted reference material in either mode.

## Retrieval tests and benchmarks

```bash
npm test
npm run benchmark:retrieval -- --output=out/retrieval-benchmark.json
```

The benchmark compares lexical and hybrid modes using the real filesystem
loader, parser, and retrieval code, with VS Code configuration stubbed. It
reports cold first-query and warm median/p95 timings, payload bytes, and raw
samples. Loading, network requests, and model inference are outside query timing.
Use `--quick` for a smaller smoke run.

Eight manually labeled synthetic cases check supporting-fact recall, including
backlinks, multiple hops, broken links, no matches, and a noisy-link
counterexample. These are diagnostic fixtures, not a representative answer-quality
study or evidence for a token-reduction percentage. Benchmark reports remain
local build artifacts. See [benchmark methodology](docs/retrieval-benchmarks.md).

Run `npm run evaluate:retrieval -- --output=out/retrieval-evaluation.json` to compare the control, lexical, and hybrid modes on repository-derived questions. The [evaluation guide](docs/retrieval-evaluation.md) covers held-out results, optional local model runs, and answer grading.

---

## File Format

Approved decisions use a versioned Markdown format with stable note IDs within each collection. Existing exports without a schema version are still readable. See the [decision note format](docs/decision-note-contracts.md) for examples and source references.

---

## Project Structure

See the [architecture overview](docs/architecture.md) for the publishing and retrieval paths.

```
src/
├── extension.ts          # Entry point, registers commands
├── types.ts              # Shared TypeScript types
├── chat/
│   ├── ChatPanel.ts      # WebviewPanel lifecycle
│   └── ChatHandler.ts    # Prompt assembly + context injection
├── context/
│   ├── ContextManager.ts # Loads .md files, builds context blocks
│   ├── ContextGraph.ts   # Weighted wikilinks and bounded multi-source Dijkstra
│   ├── MinHeap.ts        # Binary priority queue for shortest-path search
│   ├── markdownParsing.ts# Pure parsing helpers (unit tested)
│   └── FileWatcher.ts    # Watches sync folder for changes
├── llm/
│   ├── ModelRouter.ts    # Routes to Copilot / Anthropic / OpenAI
│   └── directClients.ts  # Direct Anthropic + OpenAI API clients
├── markdown/
│   └── MarkdownExporter.ts  # Generates decision drafts
├── test/
│   ├── contextGraph.test.ts     # Heap, shortest paths, graph bounds
│   ├── hybridRetrieval.test.ts  # Retrieval integration and byte budgets
│   └── markdownParsing.test.ts # Parsing tests (npm test)
└── webview/
    └── chat.html         # Chat UI (vanilla JS)
```

---

## Packaged verification

See the [desktop smoke check and two-squad pilot runbook](docs/part-6-pilot.md).

## Contributing

Find the project at https://github.com/ZayaanB/Context-Sync

**Note:** Updating the GitHub repository does **not** automatically update the extension for users. To release, bump the version in `package.json` and run `vsce publish` (requires a VS Code publisher account).
