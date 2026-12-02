const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const { scoreAnswers } = require('./score-retrieval-answers.cjs');

const modes = ['none', 'lexical', 'hybrid'];
const settings = {
  maxContextFiles: 5, maxContextBytes: 4096, maxGraphDistance: 4, maxGraphNodes: 200,
};
const digest = (text) => createHash('sha256').update(text).digest('hex');
const ratio = (num, den) => den ? num / den : null;
const percentile = (samples, p) => samples.length
  ? [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1] : null;
const key = ({ collectionId, noteId }) => `${collectionId}:${noteId}`;
const allowed = (repo, collection) => !collection.repo || repo === collection.repo;

function loadImplementation() {
  // Only host APIs are stubbed. Scope selection, file loading, lifecycle rules,
  // graph ranking, prompt assembly, and prompt fitting use production code.
  const originalLoad = Module._load;
  Module._load = function (name, ...args) {
    if (name !== 'vscode') return originalLoad.call(this, name, ...args);
    return {
      workspace: {
        getConfiguration: () => ({ get: name => settings[name] }),
        onDidChangeConfiguration: () => ({ dispose() {} }),
        createFileSystemWatcher: () => ({ onDidCreate() {}, onDidChange() {}, onDidDelete() {}, dispose() {} }),
      },
      window: { showQuickPick: async items => items.includes(settings.replayRepo) ? settings.replayRepo : undefined },
      RelativePattern: class {},
      Uri: { file: fsPath => ({ fsPath }) },
    };
  };
  try {
    return {
      ...require('../out/context/CollectionRegistry'),
      ...require('../out/llm/teamPrompt'),
      ...require('../out/llm/promptBudget'),
    };
  } finally {
    Module._load = originalLoad;
  }
}

function validateCorpus(corpus) {
  assert.ok(corpus.version && corpus.origin && corpus.notes.length && corpus.questions.length, 'Incomplete corpus');
  const notes = new Map(corpus.notes.map(note => [`${note.collection}:${note.id}`, note]));
  assert.equal(notes.size, corpus.notes.length, 'Duplicate note ID');
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  const plain = value => typeof value === 'string' && value.trim() && !/[\r\n]/.test(value);
  for (const [id, collection] of Object.entries(corpus.collections)) {
    assert.ok(validId(id) && (!collection.repo || plain(collection.repo)), `Invalid collection: ${id}`);
  }
  for (const [id, note] of notes) {
    assert.ok(Object.hasOwn(corpus.collections, note.collection) && validId(note.id)
      && plain(note.fact) && plain(note.topic) && plain(note.evidence), `Invalid note: ${id}`);
    for (const link of note.links ?? []) assert.ok(notes.has(link), `Unknown link ${link} in ${id}`);
    if (note.supersedes) assert.ok(notes.has(note.supersedes) && notes.get(note.supersedes).collection === note.collection,
      `Invalid supersedes reference in ${id}`);
  }
  const retired = new Set(corpus.notes.map(note => note.supersedes).filter(Boolean));
  assert.equal(new Set(corpus.questions.map(question => question.id)).size, corpus.questions.length, 'Duplicate question ID');
  for (const question of corpus.questions) {
    assert.ok(validId(question.id) && plain(question.query) && ['development', 'heldout'].includes(question.split)
      && Object.values(corpus.collections).some(collection => collection.repo === question.repo) && Array.isArray(question.gold),
    `Invalid question: ${question.id}`);
    for (const { source, excerpt } of question.gold) {
      const note = notes.get(source);
      assert.ok(note && !retired.has(source) && allowed(question.repo, corpus.collections[note.collection]) &&
        plain(excerpt) && note.fact.includes(excerpt), `Invalid supporting fact for ${question.id}: ${source}`);
    }
  }
}

function markdown(note) {
  const [collectionId, noteId] = note.supersedes?.split(':') ?? [];
  return [
    '---', 'schemaVersion: 1', `id: ${note.id}`, 'author: evaluation',
    'created: 2026-12-01T00:00:00Z', `topic: ${JSON.stringify(note.topic)}`,
    ...(note.supersedes ? [`supersedes: ${JSON.stringify({ collectionId, noteId })}`] : []),
    '---', '', '## Summary', note.fact, '', '## Key Decisions', `- ${note.fact}`, '',
    '## Context Links', ...(note.links ?? []).map(link => `- [[${link}]]`), '',
  ].join('\n');
}

async function materialize(root, corpus) {
  settings.repoVaults = [];
  settings.sharedVaults = [];
  for (const [id, collection] of Object.entries(corpus.collections)) {
    const folderPath = path.join(root, id);
    await fs.mkdir(folderPath);
    if (collection.repo) settings.repoVaults.push({ id, folderPath, repoId: collection.repo });
    else settings.sharedVaults.push({ id, folderPath, enabled: true });
  }
  // Equal timestamps remove run-to-run variability in lexical tie breaks.
  const timestamp = new Date('2026-12-01T00:00:00Z');
  await Promise.all(corpus.notes.map(async note => {
    const filename = path.join(root, note.collection, `${note.id}.md`);
    await fs.writeFile(filename, markdown(note), { flag: 'wx' });
    await fs.utimes(filename, timestamp, timestamp);
  }));
}

function aggregate(cases) {
  return Object.fromEntries(modes.map(mode => {
    const rows = cases.map(entry => entry.modes[mode]);
    const sum = field => rows.reduce((total, row) => total + row[field], 0);
    const providerRows = rows.filter(row => row.response);
    const tokens = providerRows.map(row => row.inputTokens).filter(Number.isInteger);
    return [mode, {
      cases: rows.length,
      sourceHits: sum('sourceHits'), sourceGold: sum('sourceGold'),
      sourceRecall: ratio(sum('sourceHits'), sum('sourceGold')),
      factHits: sum('factHits'), factGold: sum('factGold'),
      factRecall: ratio(sum('factHits'), sum('factGold')),
      selected: sum('selected'),
      nonGoldSources: sum('nonGoldSources'),
      nonGoldSourceRate: ratio(sum('nonGoldSources'), sum('selected')),
      promptBytes: sum('promptBytes'),
      fittedContextBytes: sum('fittedContextBytes'),
      retrievalAndFitMedianMs: percentile(rows.map(row => row.retrievalAndFitMs), 0.5),
      retrievalAndFitP95Ms: percentile(rows.map(row => row.retrievalAndFitMs), 0.95),
      providerP95Ms: percentile(providerRows.map(row => row.providerMs), 0.95),
      observedInputTokens: tokens.length ? tokens.reduce((total, count) => total + count, 0) : null,
      observedInputTokenSamples: tokens.length,
    }];
  }));
}

async function writeJson(filename, value) {
  const pending = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(pending, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    await fs.rename(pending, filename);
  } finally {
    await fs.rm(pending, { force: true });
  }
}

async function run(corpus, options) {
  validateCorpus(corpus);
  const questions = corpus.questions.filter(question => options.split === 'all' || question.split === options.split);
  assert.ok(questions.length, 'No questions for this split');
  const adapter = options.adapter && require(path.resolve(options.adapter));
  if (adapter) assert.ok(adapter.model && typeof adapter.generate === 'function', 'Adapter must export model and generate');
  const count = adapter?.countTurn;
  const inputBudget = Number(options['input-budget']);
  assert.ok(Number.isSafeInteger(inputBudget) && inputBudget > 0, 'Input budget must be a positive integer');
  const implementation = loadImplementation();
  const { CollectionRegistry, teamPrompt, fittedSources, fitPrompt } = implementation;
  const corpusHash = digest(JSON.stringify(corpus));
  const cases = [];
  const review = [];
  const summary = (sample) => ({
    sampleSize: sample.length,
    metrics: aggregate(sample),
    hybridImproved: sample.filter(entry => entry.modes.hybrid.factHits > entry.modes.lexical.factHits).map(entry => entry.id),
    hybridRegressed: sample.filter(entry => entry.modes.hybrid.factHits < entry.modes.lexical.factHits).map(entry => entry.id),
  });
  const compiled = path.join(__dirname, '../out');
  const implementationHash = createHash('sha256');
  for (const subfolder of ['context', 'llm']) {
    const directory = path.join(compiled, subfolder);
    for (const file of (await fs.readdir(directory)).filter(file => file.endsWith('.js')).sort()) {
      implementationHash.update(file);
      implementationHash.update(await fs.readFile(path.join(directory, file)));
    }
  }
  const git = args => {
    try {
      return execFileSync('git', args, { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return null;
    }
  };
  const gitStatus = git(['status', '--porcelain']);
  const metadata = {
    version: 1,
    corpus: { version: corpus.version, origin: corpus.origin, sha256: corpusHash },
    environment: {
      commit: git(['rev-parse', 'HEAD']), dirty: gitStatus === null ? null : !!gitStatus,
      implementationSha256: implementationHash.digest('hex'), node: process.version, platform: process.platform,
    },
    configuration: {
      split: options.split, model: adapter?.model ?? null, modelConfiguration: adapter?.configuration ?? null,
      adapterSha256: adapter ? digest(await fs.readFile(path.resolve(options.adapter))) : null,
      inputBudget, budgetUnit: count ? adapter.countUnit ?? 'adapter token estimate' : 'UTF-8 bytes with per-turn overhead',
      context: Object.fromEntries(Object.entries(settings).filter(([name]) => name.startsWith('max'))), history: 'empty',
    },
  };

  function snapshot() {
    return {
      ...metadata,
      progress: { completedQuestions: cases.length, requestedQuestions: questions.length },
      summary: {
        all: summary(cases),
        development: summary(cases.filter(entry => entry.split === 'development')),
        heldout: summary(cases.filter(entry => entry.split === 'heldout')),
      },
      cases,
    };
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'contextsync-evaluation-'));
  const registry = new CollectionRegistry();
  try {
    await materialize(root, corpus);
    let repo;
    for (const question of questions) {
      if (repo !== question.repo) {
        repo = settings.replayRepo = question.repo;
        await registry.selectRepo();
      }
      const scope = await registry.resolveScope();
      const eligible = scope.collections.map(collection => collection.id);
      assert.deepEqual(eligible, Object.entries(corpus.collections).filter(([, collection]) => allowed(repo, collection))
        .map(([id]) => id).sort((a, b) => a.localeCompare(b)), `Unexpected scope for ${question.id}`);
      const gold = question.gold.map((fact, i) => ({ ...fact, id: `f${i + 1}` }));
      const entry = { id: question.id, split: question.split, repo, query: question.query, gold, modes: {} };
      // Rotate request order within the fixed paired design.
      const offset = cases.length % modes.length;
      const order = [...modes.slice(offset), ...modes.slice(0, offset)];
      for (const mode of order) {
        const start = performance.now();
        settings.retrievalMode = mode;
        const context = mode === 'none' ? { block: '', results: [] } : registry.retrieve(question.query, scope);
        const turns = await fitPrompt(teamPrompt(question.query, [], context), inputBudget, count);
        const fitted = fittedSources(turns).map(source => key(source.ref));
        const sources = new Set(fitted);
        const contextTurn = turns.find(turn => turn.sources?.length);
        const records = contextTurn ? context.block.split('\n').map(line => JSON.parse(line)) : [];
        assert.deepEqual(records.map(record => record.source), fitted, 'Fitted source metadata diverged from context');
        for (const record of records) {
          assert.ok([record.source, ...(record.via ?? [])].every(id => eligible.includes(id.split(':')[0])),
            `Out-of-scope context in ${question.id}/${mode}`);
        }
        const messages = turns.map(({ role, content }) => ({ role, content }));
        const goldSources = new Set(gold.map(fact => fact.source));
        const row = {
          sources: fitted, records,
          sourceHits: [...goldSources].filter(source => sources.has(source)).length, sourceGold: goldSources.size,
          factHits: gold.filter(fact => records.some(record => record.source === fact.source
            && record.facts.some(value => value.includes(fact.excerpt)))).length,
          factGold: gold.length,
          selected: fitted.length,
          nonGoldSources: fitted.filter(source => !goldSources.has(source)).length,
          promptBytes: messages.reduce((total, turn) => total + Buffer.byteLength(turn.content), 0),
          fittedContextBytes: contextTurn ? Buffer.byteLength(context.block) : 0,
          retrievalAndFitMs: performance.now() - start,
        };
        if (adapter) {
          const providerStart = performance.now();
          const result = await adapter.generate(messages);
          row.providerMs = performance.now() - providerStart;
          assert.ok(typeof result?.text === 'string' && result.text.trim(), 'Model adapter returned no answer');
          assert.ok(result.inputTokens === undefined || (Number.isInteger(result.inputTokens) && result.inputTokens >= 0), 'Invalid model usage');
          row.response = result.text;
          row.inputTokens = result.inputTokens ?? null;
          row.finishReason = result.finishReason ?? null;
          row.reviewId = digest(JSON.stringify([corpusHash, adapter.model, question.id, mode, messages, result.text]));
          review.push({ id: row.reviewId, question: question.query, gold, suppliedContext: records, response: row.response });
        }
        entry.modes[mode] = row;
      }
      cases.push(entry);
      if (adapter) {
        // Only paired, complete questions are checkpointed. A long CPU run can
        // be interrupted without losing all completed model comparisons.
        const reviews = [...review].sort((a, b) => a.id.localeCompare(b.id));
        await writeJson(options['review-output'], reviews);
        await writeJson(options.output, snapshot());
        console.error(`Completed ${cases.length}/${questions.length} paired questions.`);
      }
    }
  } finally {
    registry.dispose();
    await fs.rm(root, { recursive: true, force: true });
  }
  return snapshot();
}

async function main() {
  const { values: options } = parseArgs({ options: {
    corpus: { type: 'string' }, split: { type: 'string', default: 'all' },
    output: { type: 'string' }, adapter: { type: 'string' }, 'review-output': { type: 'string' },
    'input-budget': { type: 'string', default: '12000' },
    report: { type: 'string' }, grades: { type: 'string' },
  } });
  const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
  let report;
  if (options.report || options.grades) {
    assert.ok(options.report && options.grades, 'Provide both --report and --grades');
    report = scoreAnswers(await json(options.report), await json(options.grades));
  } else {
    assert.ok(['all', 'development', 'heldout'].includes(options.split), 'Invalid split');
    assert.ok(!options.adapter || (options.output && options['review-output']), 'Model runs require --output and --review-output');
    assert.ok(!options['review-output'] || options.adapter, 'Review output requires a model adapter');
    const corpus = options.corpus ? await json(options.corpus) : require('./retrieval-evaluation-corpus.cjs');
    report = await run(corpus, options);
  }
  if (options.output) await writeJson(options.output, report);
  console.log(JSON.stringify(report.summary, null, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
