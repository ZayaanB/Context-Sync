import {
  DECISION_NOTE_SCHEMA_VERSION, DecisionSource, NoteRef, ReviewedDecisionNote, VaultCollection,
} from '../decisionContracts';
import { extractList, extractSection, parseFrontmatter } from './markdownParsing';

export const decisionIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const legacyIdPattern = /^[^:/\\|#\r\n]+\.md$/i;

function isNoteRef(value: unknown): value is NoteRef {
  if (!value || typeof value !== 'object') return false;
  const { collectionId, noteId } = value as Partial<NoteRef>;
  return typeof collectionId === 'string' && decisionIdPattern.test(collectionId) &&
    typeof noteId === 'string' && (decisionIdPattern.test(noteId) || legacyIdPattern.test(noteId));
}

function isSource(value: unknown): value is DecisionSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Partial<DecisionSource>;
  if (source.kind === 'pull-request' && typeof source.url === 'string') {
    try {
      const url = new URL(source.url);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  }
  return source.kind === 'file' && typeof source.repoId === 'string' && source.repoId.length > 0 &&
    typeof source.path === 'string' && !/[:\\\0\r\n]/.test(source.path) &&
    source.path.split('/').every(segment => segment && segment !== '.' && segment !== '..') &&
    (source.line === undefined || (Number.isSafeInteger(source.line) && source.line > 0));
}

function frontmatter(raw: string) {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  return match && { fields: parseFrontmatter(match[1]), body: text.slice(match[0].length).trim(), header: match[1] };
}

export function hasDecisionSchema(raw: string): boolean {
  return !!frontmatter(raw)?.header.split('\n').some(line => /^\s*schemaVersion\s*:/.test(line));
}

export function parseReviewedDecision(raw: string, collection: VaultCollection): ReviewedDecisionNote | null {
  const parsed = frontmatter(raw);
  if (!parsed) return null;
  const { fields, body, header } = parsed;
  const keys = header.split('\n').map(line => line.split(':', 1)[0].trim());
  if (new Set(keys).size !== keys.length) return null;
  if (fields.schemaVersion !== String(DECISION_NOTE_SCHEMA_VERSION) ||
      !decisionIdPattern.test(fields.id ?? '') || !fields.author?.trim() ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(fields.created ?? '') ||
      !Number.isFinite(Date.parse(fields.created))) return null;
  const summary = extractSection(body, 'Summary');
  const decisions = extractList(body, 'Key Decisions');
  if (!summary.trim() || decisions.length !== 1 || !decisions[0].trim()) return null;

  try {
    const topic: unknown = JSON.parse(fields.topic);
    const sources: unknown = fields.sources === undefined ? [] : JSON.parse(fields.sources);
    const supersedes: unknown = fields.supersedes === undefined ? undefined : JSON.parse(fields.supersedes);
    if (typeof topic !== 'string' || !topic.trim() || /[\r\n]/.test(topic) ||
        !Array.isArray(sources) || !sources.every(isSource) ||
        (supersedes !== undefined && !isNoteRef(supersedes))) return null;
    return {
      schemaVersion: DECISION_NOTE_SCHEMA_VERSION,
      ref: { collectionId: collection.id, noteId: fields.id },
      scope: collection.scope,
      author: fields.author,
      createdAt: fields.created,
      topic,
      summary,
      decision: decisions[0],
      sources,
      supersedes,
    };
  } catch {
    return null;
  }
}
