import { checkedThisRun, comparisonTypes } from './exploration-levels.mjs';

export const statusLabels = {
  passed: '通过',
  failed: '失败',
  pending: '待人工核对',
  blocked: '未执行或中断'
};

export const findingLabels = { passed: '通过用例', suspected: '疑似问题', observation: '观察记录' };

export function findingReviewInfo(runId, item, findingIndex) {
  return { runId, findingIndex, revision: item.reviewHistory?.length ?? 0, manualReview: item.manualReview };
}

export function reviewText(review) {
  const decision = review.status === 'passed' ? '人工通过' : '已撤销通过';
  return [decision, 'AI 原判为疑似问题', review.reason].filter(Boolean).join(' · ');
}

const ruleStatuses = { pending: '待核对', blocked: '待补测', observation: '仅有观察', passed: '核对通过', suspected: '疑似问题' };
const basisTypes = { requirement: '需求', formula: '公式', baseline: '基准' };

export function ruleBasisText(basis) {
  return basis ? `${basisTypes[basis.type]} · ${basis.reference}` : '';
}

export function ruleStatusText(rule, runId) {
  const historical = rule.evidence && rule.evidence.runId !== runId;
  return (historical ? '历史 · ' : '') + (rule.manualReview ? '人工通过' : ruleStatuses[rule.status]);
}

export function ruleDetails(rule, runId, explanations) {
  const evidence = rule.evidence;
  const explanation = evidence?.runId === runId && explanations?.[rule.recordedAt];
  const sourceReport = evidence && evidence.runId !== runId ? evidence.runId : undefined;
  const source = sourceReport ? '历史记录 ' + sourceReport : '本轮';
  return [
    { label: '测试条件', value: rule.condition },
    { label: '对照规则', value: rule.comparison && rule.comparison.baseId + ' · ' + comparisonTypes[rule.comparison.type] },
    { label: '验证假设', value: rule.comparison?.hypothesis },
    { label: '期望', value: rule.expected || '待补充' },
    { label: '独立依据', value: ruleBasisText(rule.basis) || '待补充' },
    { label: '实际观察', value: explanation?.detail || rule.actual },
    { label: '人工判定', value: rule.manualReview && reviewText(rule.manualReview) },
    { label: '验证范围', value: explanation?.scope },
    { label: '统计说明', value: explanation?.correction },
    { label: '证据', value: evidence && source + ' · 第 ' + evidence.steps.join('、') + ' 步', sourceReport },
    { label: '待补测原因', value: rule.blockedReason }
  ].filter(field => field.value);
}

// The report counts repeats over the whole run. Intervention only applies while
// the same page state persists, so changing conditions permits a fresh attempt.
export function controlActivity(steps) {
  const seen = new Set();
  const repeats = [];
  const unchanged = new Map();
  let before;
  for (const step of steps) {
    if (!step.snapshot) continue;
    const after = JSON.stringify(step.snapshot);
    if (after !== before) unchanged.clear();
    if (after === before && ['click', 'fill', 'select', 'press'].includes(step.tool)) {
      const { tool, target } = step;
      const value = tool === 'click' ? undefined : step.value;
      const action = JSON.stringify([tool, target, value]);
      const item = unchanged.get(action) ?? { tool, target, value, steps: [] };
      item.steps.push(step.id);
      unchanged.set(action, item);
      if (!step.error) {
        const key = action + after;
        if (seen.has(key)) repeats.push(step.id);
        seen.add(key);
      }
    }
    before = after;
  }
  return { repeats, blocked: [...unchanged.values()].filter(item => item.steps.length >= 2) };
}

export function repeatedUnchangedControlSteps(steps) {
  return controlActivity(steps).repeats;
}

export function checklistSummary(run) {
  const { checklist, steps } = run.exploration;
  const checked = checklist.filter(rule => checkedThisRun(rule, run.id)).length;
  const repeats = repeatedUnchangedControlSteps(steps);
  return `清单共 ${checklist.length} 条，本轮有据核对 ${checked} 条。重复且页面观察未变的控件操作 ${repeats.length} 次`
    + (repeats.length ? `（第 ${repeats.join('、')} 步）。` : '。');
}

export function findingScreenshots(evidence, stepsById) {
  return evidence.map(id => {
    const step = stepsById.get(id);
    return {
      caption: step?.reason ? `第 ${id} 步 · ${step.reason}` : `第 ${id} 步`,
      file: step?.screenshot,
      missing: step?.evidenceNote || '本步未采集到截图'
    };
  });
}

export function caseScreenshots(screenshots = []) {
  const before = screenshots.find(image => ['执行前', '请求资料'].includes(image.name));
  const after = screenshots.find(image => ['执行后', '响应资料'].includes(image.name));
  const missing = '未采集到该阶段截图（未执行、页面已关闭或截图失败）';
  return [
    { caption: before?.name || '执行前 / 请求资料', file: before?.file, missing },
    { caption: after?.name || '执行后 / 响应资料', file: after?.file, missing },
    ...screenshots.filter(image => image !== before && image !== after)
      .map(image => ({ caption: image.name || '补充截图', file: image.file }))
  ];
}
