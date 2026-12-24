import { auditConversation } from '../audit.mjs';
import { explorationProgress } from '../shared/exploration-levels.mjs';
import { findingReviewInfo } from '../shared/report-data.mjs';

// An AI summary can combine multiple rules or repeat a rule after retesting.
// Only individual records from the immutable run can be reviewed.
function reviewSections(run) {
  const ex = run.exploration;
  const sections = ex.summarySections ?? [];
  const summary = sections.find(section => section.kind === 'suspected')?.items ?? [];
  const repeated = new Set();
  const seen = new Set();
  for (const item of ex.findings) {
    if (seen.has(item.ruleId)) repeated.add(item.ruleId);
    seen.add(item.ruleId);
  }
  const suspected = [], accepted = [];
  ex.findings.forEach((finding, index) => {
    if ((finding.automaticKind ?? finding.kind) !== 'suspected') return;
    const { ruleId, module, recordedAt } = finding;
    const explanation = ex.explanations?.[recordedAt];
    const single = ruleId && !repeated.has(ruleId) && summary.find(row => row.rule === ruleId
      && row.locations?.length === 1 && row.locations[0].rules.length === 1);
    const heading = explanation?.title || single?.text || finding.title || '疑似问题';
    const text = repeated.has(ruleId) || !ruleId ? '记录 ' + (index + 1) + ' · ' + heading : heading;
    const items = finding.manualReview ? accepted : suspected;
    items.push({ rule: ruleId, text, explanation, locations: [{ module, rules: ruleId ? [ruleId] : [] }],
      review: findingReviewInfo(run.id, finding, index) });
  });
  const passed = sections.find(section => section.kind === 'passed');
  const result = sections.filter(section => section.kind === 'intro');
  if (suspected.length) result.push({ kind: 'suspected', title: '疑似缺陷', items: suspected });
  if (accepted.length || passed) result.push({ kind: 'passed', title: '通过项', items: [...accepted, ...(passed?.items ?? [])] });
  return result.concat(sections.filter(section => !['intro', 'suspected', 'passed'].includes(section.kind)));
}

export function applyFindingReviews(run, reviews) {
  const original = run.exploration;
  if (!original?.findings?.some(item => item.kind === 'suspected')) return run;
  let reviewRevision = 0;
  const findings = original.findings.map((item, index) => {
    const history = reviews['finding:' + index];
    if (item.kind !== 'suspected' || !history?.length) return item;
    reviewRevision += history.length;
    const last = history.at(-1);
    const manualReview = last.status === 'passed' ? last : undefined;
    return { ...item, automaticKind: item.kind, kind: manualReview ? 'passed' : item.kind,
      manualReview, reviewHistory: history };
  });
  const exploration = { ...original, findings, reviewRevision };
  const next = { ...run, exploration };
  exploration.summarySections = reviewSections(next);
  if (!findings.some(item => item.manualReview) || !original.checklist) return next;

  // Only the record that supplies the current rule's evidence can change that rule.
  const latest = new Map(findings.map(item => [item.ruleId, item]));
  exploration.checklist = original.checklist.map(rule => {
    const item = latest.get(rule.id);
    if (rule.status !== 'suspected' || rule.evidence?.runId !== run.id || !item?.manualReview
      || rule.recordedAt !== item.recordedAt || !item.evidence?.length
      || JSON.stringify(rule.evidence.steps) !== JSON.stringify(item.evidence)) return rule;
    return { ...rule, status: 'passed', automaticStatus: rule.status, manualReview: item.manualReview };
  });
  // A human decision is not additional test evidence.
  exploration.evidenceLevel = original.evidenceLevel ?? explorationProgress(run).evidenceLevel;
  const { pendingRetests } = explorationProgress(next);
  const prefix = '清单中仍待复测的疑点 · ';
  exploration.uncovered = (original.uncovered ?? []).flatMap(line =>
    !line.startsWith(prefix) ? [line] : pendingRetests.length ? [prefix + pendingRetests.join('、')] : []);
  next.review = auditConversation(next, pendingRetests);
  return next;
}
