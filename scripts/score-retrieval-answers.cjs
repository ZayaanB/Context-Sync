const assert = require('node:assert/strict');

function scoreAnswers(report, grades) {
  assert.equal(report.version, 1, 'Unsupported evaluation report');
  assert.ok(report.configuration.model, 'The report contains no model responses');
  assert.ok(Array.isArray(grades), 'Grades must be an array');
  const byId = new Map(grades.map(grade => [grade.id, grade]));
  assert.equal(byId.size, grades.length, 'Duplicate review ID');

  for (const entry of report.cases) {
    const facts = new Map(entry.gold.map(fact => [fact.id, fact]));
    for (const row of Object.values(entry.modes)) {
      const grade = byId.get(row.reviewId);
      assert.ok(grade, `Missing grade: ${row.reviewId}`);
      byId.delete(row.reviewId);
      const { correctFactIds, unsupportedClaims, citations, abstained } = grade;
      const validFactIds = ids => Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(id => facts.has(id));
      assert.ok(validFactIds(correctFactIds) && Number.isInteger(unsupportedClaims) && unsupportedClaims >= 0 &&
        typeof abstained === 'boolean' && Array.isArray(citations) && citations.every(citation =>
          typeof citation?.source === 'string' && citation.source && validFactIds(citation.supportsFactIds)), `Invalid grade: ${row.reviewId}`);

      const correct = new Set(correctFactIds);
      const grounded = new Set();
      let irrelevantCitations = 0;
      for (const citation of citations) {
        const record = row.records.find(record => record.source === citation.source);
        const supported = citation.supportsFactIds.filter(id => {
          const fact = facts.get(id);
          return correct.has(id) && citation.source === fact.source &&
            record?.facts.some(value => value.includes(fact.excerpt));
        });
        if (!supported.length) irrelevantCitations++;
        supported.forEach(id => grounded.add(id));
      }
      const answerable = facts.size > 0;
      const answeredCorrectly = answerable && !abstained && correct.size === facts.size && unsupportedClaims === 0;
      row.review = grade;
      row.answerScores = {
        answerable,
        answeredCorrectly,
        groundedCorrectly: answeredCorrectly && grounded.size === facts.size && irrelevantCitations === 0,
        correctAbstention: !answerable && abstained && unsupportedClaims === 0 && citations.length === 0,
        citations: citations.length,
        irrelevantCitations,
      };
    }
  }
  assert.equal(byId.size, 0, 'Grades contain unknown or stale review IDs');

  for (const [split, summary] of Object.entries(report.summary)) {
    const cases = report.cases.filter(entry => split === 'all' || entry.split === split);
    const pairwise = [];
    for (const [mode, metrics] of Object.entries(summary.metrics)) {
      const scores = cases.map(entry => entry.modes[mode].answerScores);
      const answerableCases = scores.filter(score => score.answerable).length;
      const correctAnswers = scores.filter(score => score.answeredCorrectly).length;
      const groundedAnswers = scores.filter(score => score.groundedCorrectly).length;
      const unanswerableCases = scores.length - answerableCases;
      const correctAbstentions = scores.filter(score => score.correctAbstention).length;
      const citations = scores.reduce((total, score) => total + score.citations, 0);
      const irrelevantCitations = scores.reduce((total, score) => total + score.irrelevantCitations, 0);
      const ratio = (num, den) => den ? num / den : null;
      metrics.answers = {
        answerableCases, correctAnswers, groundedAnswers, unanswerableCases, correctAbstentions,
        citations, irrelevantCitations,
        answerAccuracy: ratio(correctAnswers, answerableCases),
        groundedAnswerAccuracy: ratio(groundedAnswers, answerableCases),
        abstentionAccuracy: ratio(correctAbstentions, unanswerableCases),
        irrelevantCitationRate: ratio(irrelevantCitations, citations),
      };
    }
    for (const entry of cases) {
      const lexical = entry.modes.lexical.answerScores.groundedCorrectly;
      const hybrid = entry.modes.hybrid.answerScores.groundedCorrectly;
      if (hybrid !== lexical) pairwise.push({ id: entry.id, change: hybrid ? 'improved' : 'regressed' });
    }
    summary.groundedAnswerChanges = pairwise;
  }
  return report;
}

module.exports = { scoreAnswers };
