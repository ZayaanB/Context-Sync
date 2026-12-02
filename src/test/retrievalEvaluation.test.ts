import assert from 'node:assert/strict';
import { test } from 'node:test';

const { scoreAnswers } = require('../../scripts/score-retrieval-answers.cjs');

function comparison() {
  const question = {
    id: 'question', split: 'heldout',
    gold: [{ id: 'f1', source: 'repo:current', excerpt: 'Deploy on Tuesday.' }],
    modes: {
      none: { reviewId: 'control', records: [] },
      lexical: { reviewId: 'lexical', records: [{ source: 'repo:current', facts: ['Deploy on Tuesday.'] }] },
      hybrid: { reviewId: 'hybrid', records: [{ source: 'repo:current', facts: ['Deploy on Thursday.'] }] },
    },
  };
  const report = {
    version: 1, configuration: { model: 'fixture' }, cases: [question],
    summary: { heldout: { metrics: { none: {}, lexical: {}, hybrid: {} } } },
  };
  const grades = Object.values(question.modes).map(({ reviewId }) => ({
    id: reviewId, correctFactIds: ['f1'], abstained: false, unsupportedClaims: 0,
    citations: [{ source: 'repo:current', supportsFactIds: ['f1'] }],
  }));
  return { report, grades };
}

test('a correct claim is grounded only when the cited excerpt reached the model', () => {
  const { report, grades } = comparison();
  const { metrics, groundedAnswerChanges } = scoreAnswers(report, grades).summary.heldout;
  assert.equal(metrics.none.answers.answerAccuracy, 1);
  assert.equal(metrics.none.answers.groundedAnswerAccuracy, 0);
  assert.equal(metrics.none.answers.irrelevantCitationRate, 1);
  assert.equal(metrics.lexical.answers.groundedAnswerAccuracy, 1);
  assert.equal(metrics.hybrid.answers.groundedAnswerAccuracy, 0);
  assert.deepEqual(groundedAnswerChanges, [{ id: 'question', change: 'regressed' }]);
});

test('grading rejects missing and stale response IDs before reporting results', () => {
  const { report, grades } = comparison();
  assert.throws(() => scoreAnswers(report, grades.slice(1)), /Missing grade/);
  assert.throws(() => scoreAnswers(report, [...grades, { ...grades[0], id: 'stale' }]), /stale review IDs/);
});
