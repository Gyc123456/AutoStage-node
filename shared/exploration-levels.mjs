export const explorationLevels = {
  standard: { label: '探索测试', description: '核对主要流程和业务规则' },
  deep: { label: '深度探索', description: '对照边界与联动，验证假设并复测疑点' }
};

// Retired types remain readable in saved reports but cannot start new runs.
export function explorationLabel(level) {
  return level === 'enhanced' ? '历史增强档' : explorationLevels[level]?.label;
}

export const comparisonTypes = { boundary: '边界值', combination: '条件组合', linkage: '功能联动' };

// An observation, wait or report entry by itself cannot establish a new experiment.
export function hasTestAction(steps, ruleIds, after, through) {
  return steps.some(step => step.id > after && step.id <= through && step.snapshot && !step.error
    && ruleIds.includes(step.ruleId) && ['click', 'fill', 'press', 'select', 'navigate'].includes(step.tool));
}

export function checkedThisRun(rule, runId) {
  return Boolean(runId && rule?.evidence?.runId === runId && rule.evidence.steps?.length && rule.basis && rule.expected
    && ['passed', 'suspected'].includes(rule.status));
}

// Compute coverage from the current definitions and evidence, including after a rule is revised.
export function explorationProgress(run) {
  const { checklist = [], findings, steps } = run.exploration;
  const rules = new Map(checklist.map(rule => [rule.id, rule]));
  const observations = new Map(steps.filter(step => step.snapshot).map(step => [step.id, step.snapshot]));
  const comparisons = [];
  const pendingComparisons = [];
  const pendingRetests = [];
  const retests = findings.filter(item => item.retestOf);
  for (const rule of checklist) {
    if (rule.status === 'suspected' && !retests.some(item => item.ruleId === rule.id && item.kind === 'suspected'
      && rule.evidence?.runId === run.id && item.recordedAt === rule.recordedAt)) {
      pendingRetests.push(rule.id);
    }
    if (!rule.comparison) continue;
    const base = rules.get(rule.comparison.baseId);
    if (checkedThisRun(base, run.id) && checkedThisRun(rule, run.id) && base.condition !== rule.condition) {
      const first = Math.max(...base.evidence.steps);
      const second = Math.max(...rule.evidence.steps);
      if (observations.has(first) && observations.has(second)
        && hasTestAction(steps, [base.id, rule.id], Math.min(first, second), Math.max(first, second))
        && JSON.stringify(observations.get(first)) !== JSON.stringify(observations.get(second))) {
        comparisons.push({ baseId: base.id, ruleId: rule.id, baseStep: first, testStep: second });
        continue;
      }
    }
    pendingComparisons.push(rule.id);
  }
  // Rate only the current run. A retest must belong to a current comparison,
  // and a revised rule cannot take credit for an earlier version's retest.
  const paired = new Set(comparisons.flatMap(pair => [pair.baseId, pair.ruleId]));
  const types = new Set(comparisons.map(pair => rules.get(pair.ruleId).comparison.type));
  const experiments = new Set(comparisons.map(({ baseStep, testStep }) =>
    Math.min(baseStep, testStep) + '-' + Math.max(baseStep, testStep)));
  const retestedPair = retests.some(item => paired.has(item.ruleId) && item.recordedAt === rules.get(item.ruleId).recordedAt);
  const openSuspects = pendingRetests.filter(id => rules.get(id).evidence?.runId === run.id);
  let evidenceLevel = checklist.some(rule => checkedThisRun(rule, run.id)) ? 'standard' : null;
  if (!openSuspects.length && (retestedPair || (types.size >= 2 && experiments.size >= 2))) evidenceLevel = 'deep';
  return { comparisons, pendingComparisons, retests, pendingRetests, evidenceLevel };
}

export function levelSummary(run) {
  const ex = run.exploration;
  const label = explorationLabel(ex.level);
  if (!label) return '';
  const used = Math.max(0, ex.steps.filter(step => !step.manual).length - 1);
  const limit = ex.maxDecisions; // Only historical reports have a decision ceiling.
  const usage = tokenSummary(ex.usage);
  return `${label} · 已用 ${used}${limit ? ' / ' + limit : ''} 次决策` + (usage ? ' · ' + usage : '') + (ex.durationMinutes ? ' · 限时 ' + ex.durationMinutes + ' 分钟' : '');
}

export function tokenSummary(usage) {
  if (!usage?.calls) return '';
  return (usage.estimated ? '约 ' : '') + usage.total.toLocaleString('zh-CN')
    + (usage.limit ? ' / ' + usage.limit.toLocaleString('zh-CN') : '') + ' Token';
}

export function explorationEvidenceLines(run) {
  const ex = run.exploration;
  if (!ex.level) return [];
  const { comparisons, pendingComparisons, retests, pendingRetests, evidenceLevel } = explorationProgress(run);
  const skipped = ex.steps.filter(step => step.skipped).map(step => step.id);
  const grade = explorationLabel(ex.evidenceLevel === undefined ? evidenceLevel : ex.evidenceLevel) ?? '暂未评级，缺少有明确依据的核对结果';
  const lines = [`本轮证据等级 · ${grade}。完成 ${comparisons.length} 组对照，复测 ${retests.length} 次。`];
  if (ex.level === 'deep' && evidenceLevel !== 'deep') {
    if (!comparisons.length) lines.push('尚缺少两种不同条件下的本轮操作和对照证据。');
    lines.push('深度探索要求完成两类对照或复测对照中的疑点，且本轮发现的疑点均已复测。');
  }
  for (const pair of comparisons) {
    const type = ex.checklist.find(rule => rule.id === pair.ruleId).comparison.type;
    lines.push(`${comparisonTypes[type]} · ${pair.baseId} 第 ${pair.baseStep} 步 ↔ ${pair.ruleId} 第 ${pair.testStep} 步`);
  }
  for (const item of retests) {
    const source = item.retestOf.runId === run.id ? '本轮' : '历史记录 ' + item.retestOf.runId + ' · ';
    const result = item.manualReview ? '人工通过（AI 原判仍有差异）' : item.kind === 'suspected' ? '仍有差异' : '本次未再出现';
    lines.push(`${item.ruleId} 复测${result} · ${source}第 ${item.retestOf.steps.join('、')} 步 → 本轮第 ${item.evidence.join('、')} 步`);
  }
  if (pendingComparisons.length) lines.push('缺少成对证据的规则 · ' + pendingComparisons.join('、'));
  if (pendingRetests.length) lines.push('待复测的疑点 · ' + pendingRetests.join('、'));
  if (skipped.length) lines.push(`已跳过重复操作 · 第 ${skipped.join('、')} 步`);
  return lines;
}
