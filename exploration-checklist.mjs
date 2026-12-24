import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ruleBasisText } from './shared/report-data.mjs';
import { comparisonTypes, hasTestAction } from './shared/exploration-levels.mjs';

export const ruleIdSchema = z.string().regex(/^R[1-9]\d{0,8}$/, '规则编号示例 R1、R2');
export const ruleUpdateSchema = z.object({
  id: ruleIdSchema,
  title: z.string().trim().min(1).max(200).optional(),
  condition: z.string().trim().min(1).max(600).optional(),
  expected: z.string().trim().max(1500).optional(),
  comparison: z.object({
    baseId: ruleIdSchema,
    type: z.enum(Object.keys(comparisonTypes)),
    hypothesis: z.string().trim().min(1).max(600)
  }).strict().nullable().optional(),
  basis: z.object({
    type: z.enum(['requirement', 'formula', 'baseline']),
    reference: z.string().trim().min(1).max(1000)
  }).strict().nullable().optional(),
  blockedReason: z.string().trim().max(600).optional()
}).strict();

function validateComparisons(rules) {
  const checked = new Set();
  for (const rule of rules.values()) {
    const path = new Set();
    let current = rule;
    while (current.comparison && !checked.has(current.id)) {
      if (path.has(current.id)) throw new Error('对照规则不能形成循环，请检查 ' + current.id + ' 的 baseId。');
      path.add(current.id);
      const base = rules.get(current.comparison.baseId);
      if (!base) throw new Error('对照基准 ' + current.comparison.baseId + ' 尚未登记。');
      current = base;
    }
    for (const id of path) checked.add(id);
  }
}

// Work on replacements so an invalid rule or evidence reference rejects the entire decision.
export function applyChecklistDecision(checklist, decision, runId, steps, level = 'standard') {
  const rules = new Map(checklist.map(rule => [rule.id, rule]));
  for (const update of decision.ruleUpdates ?? []) {
    const { status, actual, evidence, recordedAt, module, manualReview, automaticStatus, ...definition } = rules.get(update.id) ?? {};
    const next = { ...definition, ...update };
    if (!next.blockedReason) delete next.blockedReason;
    if (!next.comparison) delete next.comparison;
    if (!next.title || !next.condition) throw new Error('新增规则 ' + update.id + ' 需要 title 和 condition。');
    if (!isDeepStrictEqual(definition, next)) {
      rules.set(next.id, { ...next, status: next.blockedReason ? 'blocked' : 'pending' });
    }
  }
  if (decision.ruleUpdates?.length) validateComparisons(rules);
  const rule = rules.get(decision.ruleId);
  if (decision.ruleId && !rule) throw new Error('未知规则 ' + decision.ruleId + '，请用 ruleUpdates 登记后再引用。');
  if (decision.tool !== 'record') return { checklist: [...rules.values()] };

  const finding = { ...decision.finding, evidence: [...new Set(decision.finding.evidence)] };
  if (finding.evidence.some(id => !steps.some(step => step.id === id && step.snapshot))) {
    throw new Error('发现必须引用本轮真实的页面观察编号。');
  }
  if (finding.kind !== 'observation' && (!rule?.expected || !rule.basis)) {
    throw new Error('通过和疑似问题需要关联规则、明确期望及独立依据，依据不足时请记录 observation。');
  }
  if (rule) {
    if (finding.expected && finding.expected !== rule.expected) {
      throw new Error('发现的期望与清单不同。沿用清单期望时省略 finding.expected，有新依据时用 ruleUpdates 修订。');
    }
    if (rule.status === 'suspected' && rule.evidence && finding.kind !== 'observation') {
      const after = rule.evidence.runId === runId ? rule.recordedAt ?? Math.max(...rule.evidence.steps) : 0;
      const through = Math.max(...finding.evidence);
      if (hasTestAction(steps, [rule.id], after, through)) {
        finding.retestOf = rule.evidence;
      } else if (level === 'deep') {
        throw new Error('复测 ' + rule.id + ' 需要以该 ruleId 重新操作，并引用操作后的新页面观察。无法复测时请写入未覆盖项。');
      }
    }
    Object.assign(finding, { ruleId: rule.id, condition: rule.condition,
      expected: rule.expected || '', basis: ruleBasisText(rule.basis) || finding.basis || '' });
    const updated = { ...rule, recordedAt: steps.at(-1)?.id, status: finding.kind,
      actual: finding.actual, evidence: { runId, steps: finding.evidence } };
    delete updated.manualReview;
    delete updated.automaticStatus;
    if (finding.kind !== 'observation') delete updated.blockedReason;
    rules.set(rule.id, updated);
  }
  return { checklist: [...rules.values()], finding };
}
