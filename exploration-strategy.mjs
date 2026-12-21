import { explorationProgress } from './shared/exploration-levels.mjs';

const comparisonInstruction = `在目标范围内选择高风险规则建立对照。先记录一个有依据的基准条件，再改变一个边界值、组合条件或联动因素。为每种条件单建规则，变体在 ruleUpdates 的规则中加 comparison，例如 {"baseId":"R1","type":"boundary","hypothesis":"输入从下限变为低于下限后，应显示范围提示"}。type 可为 boundary、combination、linkage。只用已登记的基准，避免循环。关联的操作与 record 均填顶层 ruleId。两组分别取本轮证据，确认条件变化在页面或控件状态中可见，说明改变了什么、预期与实际有何差别。
根据 progress 中待对照、待复测和待核对的规则调整优先级，只做当前目标内的验证。blockedActions 已连续两次未带来变化，改选可见选项、用键盘、改变输入条件或换一条规则。遇到限制时说明缺少什么证据。`;

const instructions = {
  standard: '优先核对主要流程和代表性边界，尽量在20次决策内完成有价值的探索。',
  deep: comparisonInstruction + `
围绕关键规则先写可被验证的假设，结合前置条件与下游结果安排对照。发现异常先检查其他解释，优先从相同初始条件复测同一规则，再追查联动影响。复测使用原 ruleId，重新执行与疑点有关的操作，引用新的页面观察 record。保持原条件与依据，单独记录不同条件的变体。未发现差异时，在目标和依据允许的范围内尝试第二类对照，如边界值与功能联动。避免重复引用同一结果。无法安全复测时说明原因，给出未覆盖项或提问。`
};

export function strategyInstruction(level) {
  return instructions[level];
}

export function nextChecks(run) {
  const { comparisons, pendingComparisons, pendingRetests, evidenceLevel } = explorationProgress(run);
  const pending = run.exploration.checklist.filter(rule => ['pending', 'observation'].includes(rule.status) && !rule.blockedReason);
  return { comparisons, pendingComparisons, pendingRetests, evidenceLevel, pendingRules: pending.map(rule => rule.id) };
}

export function blockedActionReason(blocked, action, snapshot) {
  const match = blocked.find(item => item.tool === action.tool && item.target === action.target
    && (action.tool === 'click' || item.value === action.value));
  if (!match) return '';
  const options = snapshot.controls.filter(item => item.role === 'option' && !item.disabled).slice(0, 6);
  const alternative = options.length ? '请用 click 选择可见选项 ' + options.map(item => item.id).join('、')
    : '请切换输入条件、操作方式或规则，仍受阻时注明原因';
  return `第 ${match.steps.join('、')} 步的相同操作未改变页面，已跳过本次重复操作。${alternative}。`;
}

// Give exploration one chance to collect missing evidence before finishing.
export function followUpBeforeFinish(run, decision, remaining) {
  const ex = run.exploration;
  if (ex.level !== 'deep' || remaining < 3 || decision.questions?.length || decision.uncovered?.length
    || ex.steps.some(step => step.followUp)) return '';
  const progress = nextChecks(run);
  const active = ex.checklist.filter(rule => !rule.blockedReason && rule.evidence?.runId === run.id);
  const suspect = active.find(rule => progress.pendingRetests.includes(rule.id));
  if (suspect) return `请优先复测 ${suspect.id}，使用原条件重新操作并记录新观察。若无法复测，请说明限制后结束。`;
  if (!progress.comparisons.length && active.length) {
    return '尚无本轮成对证据。请在目标内补充一组有依据的对照，若不适用或受阻，请说明后结束。';
  }
  if (progress.comparisons.length && progress.evidenceLevel !== 'deep') {
    return '已完成一类对照。请在目标和依据允许的范围内补充另一类对照，例如验证下游联动。若不适用，请说明后结束。';
  }
  return '';
}
