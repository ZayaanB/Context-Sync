# Context Sync architecture

Context Sync is a TypeScript extension that runs in the local VS Code extension host. It turns reviewed AI chat decisions into Markdown notes that teammates can retrieve later. Each developer indexes their local copy of the vault. A folder sync client such as OneDrive delivers the files between machines.

## System at a glance

```mermaid
flowchart LR
    Panel["Context Sync panel"] --> Prompt["Scoped prompt assembly"]
    Chat["@contextsync in Copilot Chat"] --> Prompt
    Vault["Local Markdown vaults"] --> Index["Local index"]
    Index --> Prompt
    Prompt --> Model["Selected model provider"]
    Panel --> Review["Review and approve a draft"]
    Review --> Queue["Local publication queue"]
    Queue --> Vault
    Vault --> Sync["Folder sync client"] --> Team["Teammate's local vaults"]
```

| Component | Entry point | Responsibility |
| --- | --- | --- |
| VS Code integration | [extension.ts](../src/extension.ts), [ChatPanel.ts](../src/chat/ChatPanel.ts) | Registers the panel, chat participant, and recovery commands. |
| Vault index | [CollectionRegistry.ts](../src/context/CollectionRegistry.ts), [FileWatcher.ts](../src/context/FileWatcher.ts) | Selects eligible vaults and keeps their local indexes up to date. |
| Retrieval and prompts | [ContextManager.ts](../src/context/ContextManager.ts), [ContextGraph.ts](../src/context/ContextGraph.ts), [teamPrompt.ts](../src/llm/teamPrompt.ts) | Ranks notes, builds bounded context, and tracks sources through prompt fitting. |
| Drafts and publication | [MarkdownExporter.ts](../src/markdown/MarkdownExporter.ts), [DurablePublicationQueue.ts](../src/chat/DurablePublicationQueue.ts) | Generates reviewable drafts and retries approved writes to the verified vault. |

## Read path

1. **Select the scope.** Search the active repo’s vault and enabled shared vaults. The extension selects these collections before ranking or following links. Folder permissions govern access to the underlying files.
2. **Find current notes.** The index reads Markdown and tracks file changes. Valid replacements hide superseded notes from search while preserving their history. Unresolved conflicts stay out of search.
3. **Fit the prompt.** Lexical search ranks keyword matches by default. Optional hybrid search also follows in-scope links with bounded, weighted Dijkstra traversal. Both chat surfaces attach citations for the notes that survive the model input budget.

## Write path and recovery

The panel can ask the selected model to draft a note from recent chat. The author edits the Markdown and approves the destination. The queue saves the approved text before writing the shared file. Retries check the vault’s directory identity and use the same approved bytes. Once the write is recorded, the local receipt keeps the note ID, destination, hash, and timestamps.

**Saved locally** confirms the sender wrote the file. **Indexed locally** confirms an installation scanned the vault. Teammate visibility is measured on the receiving machine. Private chat stays out of local history and drafts. Its requests still reach the selected model provider. [Note format](decision-note-contracts.md) · [Pilot walkthrough](part-6-pilot.md)

## Retrieval results

On 12 repository-derived held-out questions, lexical and hybrid each found **13 of 13 labeled sources**. Lexical sent **19% fewer context bytes**. On the separate eight-case synthetic set, hybrid raised supporting-fact recall from **10/15 to 14/15**. [Evaluation guide](retrieval-evaluation.md) · [Synthetic benchmark](retrieval-benchmarks.md)
