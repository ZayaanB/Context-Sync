import { readdir, readFile, lstat } from 'fs/promises';
import { createHash } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ContextFile } from '../types';
import { NoteRef, RankedDecisionResult, ReviewedDecisionNote, VaultCollection } from '../decisionContracts';
import { decisionLifecycle } from './DecisionLifecycle';
import { hasDecisionSchema, parseReviewedDecision } from './reviewedDecisionParsing';
import { parseContextMarkdown, sanitiseField, tokenise } from './markdownParsing';
import { buildContextGraph, dijkstra, GraphPath, WeightedGraph } from './ContextGraph';

const LOAD_BATCH_SIZE = 50;
const MAX_FILE_SIZE_BYTES = 1024 * 1024;
const MIN_CONTEXT_RECORD_BYTES = Buffer.byteLength('{"source":"","tags":[],"topic":"","facts":[]}');
const folderKey = (folder: string): string => process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
const bounded = (value: unknown, fallback: number, minimum: number, maximum: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;

export interface IndexedContextFile extends ContextFile {
  ref?: NoteRef;
  digest?: string;
  reviewed?: ReviewedDecisionNote;
}

interface ContextCandidate {
  file: IndexedContextFile;
  score: number;
  graphPath?: GraphPath;
}

export class ContextManager {
  private _files = new Map<string, IndexedContextFile>();
  private _pendingLoad?: Map<string, IndexedContextFile>;
  private _folder?: string;
  private _generation = 0;
  private _revisions = new Map<string, number>();
  private _tokenSets = new WeakMap<ContextFile, Set<string>>();
  private _graph?: WeightedGraph;

  private _scanAvailable = false;
  private _lastSuccessfulScanAt?: string;

  constructor(private readonly _collection?: VaultCollection) {}

  get scanAvailable(): boolean { return this._scanAvailable; }
  get lastSuccessfulScanAt(): string | undefined { return this._lastSuccessfulScanAt; }
  get files(): Iterable<IndexedContextFile> { return this._files.values(); }

  get fileCount(): number { return this._files.size; }

  public clear(): void {
    this._generation++;
    this._folder = undefined;
    this._scanAvailable = false;
    this._lastSuccessfulScanAt = undefined;
    this._files.clear();
    this._pendingLoad = undefined;
    this._revisions.clear();
    this._graph = undefined;
  }

  public async loadFromFolder(folderPath: string): Promise<void> {
    const folder = path.resolve(folderPath);
    if (this._folder !== folderKey(folder)) this.clear();
    this._folder = folderKey(folder);
    const generation = ++this._generation;
    const scanRevisions = new Map(this._revisions);
    const next = new Map<string, IndexedContextFile>();
    this._pendingLoad = next;
    try {
      const entries = (await readdir(folder)).filter(f => f.toLowerCase().endsWith('.md'));
      for (let i = 0; i < entries.length; i += LOAD_BATCH_SIZE) {
        if (generation !== this._generation) return;
        await Promise.all(entries.slice(i, i + LOAD_BATCH_SIZE).map(async filename => {
          const revision = scanRevisions.get(filename) ?? 0;
          const parsed = await this._parseMarkdownFile(path.join(folder, filename), filename);
          if (generation === this._generation && revision === (this._revisions.get(filename) ?? 0) && parsed) {
            next.set(filename, parsed);
          }
        }));
      }
      if (generation === this._generation) {
        this._files = next;
        this._scanAvailable = true;
        this._lastSuccessfulScanAt = new Date().toISOString();
        this._graph = undefined;
      }
    } catch {
      if (generation === this._generation) {
        this._files.clear();
        this._graph = undefined;
        this._scanAvailable = false;
        if (!this._collection) vscode.window.showWarningMessage(`ContextSync: Could not read sync folder: "${folder}".`);
      }
    } finally {
      if (this._pendingLoad === next) this._pendingLoad = undefined;
    }
  }

  public async updateFile(filePath: string, filename: string): Promise<void> {
    if (folderKey(path.dirname(path.resolve(filePath))) !== this._folder) return;
    const generation = this._generation;
    const revision = (this._revisions.get(filename) ?? 0) + 1;
    this._revisions.set(filename, revision);
    const parsed = await this._parseMarkdownFile(filePath, filename);
    if (generation !== this._generation || revision !== this._revisions.get(filename)) return;
    this._graph = undefined;
    if (parsed) {
      this._files.set(filename, parsed);
      this._pendingLoad?.set(filename, parsed);
    } else {
      this._files.delete(filename);
      this._pendingLoad?.delete(filename);
    }
  }

  public removeFile(filename: string): void {
    this._revisions.set(filename, (this._revisions.get(filename) ?? 0) + 1);
    this._files.delete(filename);
    this._pendingLoad?.delete(filename);
    this._graph = undefined;
  }

  public buildContextBlock(query: string): string {
    return this._buildContext(query, this._files).block;
  }

  public buildScopedContext(query: string, lifecycle: ReturnType<typeof decisionLifecycle>) {
    return {
      ...this._buildContext(query, lifecycle.current),
      revision: lifecycle.revision,
      issues: lifecycle.issues,
    };
  }

  private _contextKey(file: IndexedContextFile): string {
    return file.ref ? `${file.ref.collectionId}:${file.ref.noteId}` : file.filename;
  }

  private _buildContext(query: string, files: ReadonlyMap<string, IndexedContextFile>) {
    const config = vscode.workspace.getConfiguration('contextSync');
    const maxFiles = Math.floor(bounded(config.get('maxContextFiles'), 5, 1, 50));
    const maxBytes = Math.floor(bounded(config.get('maxContextBytes'), 4096, 512, 65536));
    const querySet = new Set(tokenise(query));
    const queryTokens = [...querySet];
    const scored = [...files.values()].map(file => {
      let tokens = this._tokenSets.get(file);
      if (!tokens) { tokens = new Set(file.tokens); this._tokenSets.set(file, tokens); }
      // Iterate the smaller vocabulary so large pasted prompts cannot multiply work per note.
      let score: number;
      if (queryTokens.length <= tokens.size) {
        score = queryTokens.reduce((overlap, token) => overlap + Number(tokens.has(token)), 0);
      } else {
        score = 0;
        for (const token of tokens) score += Number(querySet.has(token));
      }
      return { file, score };
    });
    const lexical = scored.filter(s => s.score > 0)
      .sort((a, b) => b.score - a.score || this._compareFiles(a.file, b.file));
    if (!lexical.length) return { block: '', results: [] };
    const { candidates, graphSlots } = this._hybridCandidates(lexical, maxFiles, config, files);
    const selected = new Set<string>();
    const lines: string[] = [];
    const results: RankedDecisionResult[] = [];
    let graphCount = 0;
    let bytes = 0;
    let renderAttempts = 0;
    for (const candidate of candidates) {
      if (selected.size >= maxFiles) break;
      if (selected.has(this._contextKey(candidate.file)) || (candidate.graphPath && graphCount >= graphSlots)) continue;
      const separator = lines.length ? 1 : 0;
      if (maxBytes - bytes - separator < MIN_CONTEXT_RECORD_BYTES || renderAttempts >= maxFiles * 10) break;
      renderAttempts++;
      const rendered = this._renderCandidate(candidate, querySet, maxBytes - bytes - separator);
      if (!rendered) continue;
      const { line, excerpts } = rendered;
      const { file, graphPath, score } = candidate;
      if (file.ref) {
        results.push({
          ref: file.ref, filename: file.filename, kind: file.digest ? 'reviewed' : 'legacy',
          topic: file.topic, excerpts, score,
          graph: graphPath && { distance: graphPath.distance, path: graphPath.path.map(key => files.get(key)!.ref!) },
        });
      }
      lines.push(line);
      bytes += Buffer.byteLength(line, 'utf8') + separator;
      selected.add(this._contextKey(candidate.file));
      if (candidate.graphPath) graphCount++;
    }
    return { block: lines.join('\n'), results };
  }

  private _compareFiles(a: IndexedContextFile, b: IndexedContextFile): number {
    return b.modifiedAt.getTime() - a.modifiedAt.getTime() || (this._contextKey(a) < this._contextKey(b) ? -1 : this._contextKey(a) > this._contextKey(b) ? 1 : 0);
  }

  private _hybridCandidates(
    lexical: ContextCandidate[], maxFiles: number, config: vscode.WorkspaceConfiguration,
    files: ReadonlyMap<string, IndexedContextFile>,
  ): { candidates: ContextCandidate[]; graphSlots: number } {
    const graphSlots = Math.min(2, Math.floor(maxFiles / 2));
    const maxDistance = bounded(config.get('maxGraphDistance'), 4, 0, 10);
    if (config.get('retrievalMode') !== 'hybrid' || !graphSlots || !maxDistance) return { candidates: lexical, graphSlots: 0 };
    const buildGraph = () => buildContextGraph(files.values(), file => this._contextKey(file));
    const graph = files === this._files ? this._graph ?? (this._graph = buildGraph()) : buildGraph();
    if (!graph.size) return { candidates: lexical, graphSlots: 0 };

    const seeds = lexical.slice(0, Math.min(3, maxFiles - graphSlots)).map(candidate => ({
      id: this._contextKey(candidate.file),
      distance: 1 - candidate.score / lexical[0].score,
    }));
    const maxVisited = Math.floor(bounded(config.get('maxGraphNodes'), 200, 1, 1000));
    const search = dijkstra(graph, seeds, {
      maxDistance,
      maxVisited,
      maxEdges: maxVisited * 20,
    });
    const scores = new Map(lexical.map(candidate => [this._contextKey(candidate.file), candidate.score]));
    const supporting: ContextCandidate[] = [];
    for (const [filename, graphPath] of search.paths) {
      const file = files.get(filename);
      if (file && graphPath.path.length > 1) supporting.push({ file, score: scores.get(filename) ?? 0, graphPath });
    }
    supporting.sort((a, b) => a.graphPath!.distance - b.graphPath!.distance || b.score - a.score || this._compareFiles(a.file, b.file));
    // Keep the strongest direct match first; linked notes have a small, explicit quota.
    return { candidates: [lexical[0], ...supporting, ...lexical.slice(1)], graphSlots };
  }

  private _renderCandidate(candidate: ContextCandidate, querySet: Set<string>, byteLimit: number) {
    const file = candidate.file;
    const fields = [file.summary, ...file.keyDecisions].filter(Boolean);
    const relevant = fields.map((text, index) => ({ text, index, score: tokenise(text).filter(t => querySet.has(t)).length }))
      .sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 3);
    const record: { source: string; tags: string[]; topic: string; facts: string[]; kind?: 'reviewed' | 'legacy'; via?: string[]; distance?: number } = {
      source: this._contextKey(file), tags: file.tags, topic: sanitiseField(file.topic, 120), facts: relevant.map(f => sanitiseField(f.text, 300)),
    };
    if (file.ref) record.kind = file.reviewed ? 'reviewed' : 'legacy';
    if (candidate.graphPath) {
      record.via = candidate.graphPath.path;
      record.distance = Math.round(candidate.graphPath.distance * 1000) / 1000;
    }
    let line = JSON.stringify(record);
    if (Buffer.byteLength(line, 'utf8') > byteLimit) { record.tags = []; line = JSON.stringify(record); }
    while (Buffer.byteLength(line, 'utf8') > byteLimit && record.facts.length > 1) {
      record.facts.pop();
      line = JSON.stringify(record);
    }
    // Drop whole records/passages rather than splitting JSON or technical facts.
    return Buffer.byteLength(line, 'utf8') <= byteLimit ? { line, excerpts: record.facts } : undefined;
  }

  public findRelatedByTags(tags: string[], excludeSessionId: string): string[] {
    return [...this._files.values()].filter(f => !f.filename.startsWith(`chat_${excludeSessionId}`))
      .map(f => ({ f, score: new Set(f.tags.filter(t => tags.includes(t))).size }))
      .filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 3)
      .map(r => r.f.filename.replace(/\.md$/i, ''));
  }

  public getLoadedFileNames(): string[] { return [...this._files.keys()]; }

  private async _parseMarkdownFile(filePath: string, filename: string): Promise<IndexedContextFile | null> {
    // Sync clients may briefly replace a file while a change event is being handled.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const stats = await lstat(filePath);
        if (!stats.isFile() || stats.size > MAX_FILE_SIZE_BYTES) return null;
        const raw = await readFile(filePath, 'utf-8');
        if (Buffer.byteLength(raw) > MAX_FILE_SIZE_BYTES) return null;
        const parsed = parseContextMarkdown(raw, filename, stats.mtime);
        if (parsed && this._collection) {
          if (!hasDecisionSchema(raw)) {
            return { ...parsed, ref: { collectionId: this._collection.id, noteId: filename } };
          }
          const decision = parseReviewedDecision(raw, this._collection);
          return decision ? { ...parsed, ref: decision.ref, reviewed: decision, digest: createHash('sha256').update(raw).digest('hex') } : null;
        }
        if (parsed || attempt === 2) return parsed;
      } catch { if (attempt === 2) return null; }
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
    }
    return null;
  }
}
