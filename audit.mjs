import { hasAssertion } from './plan.mjs';
import { draftSchema } from './draft.mjs';

const vague = value => /^(?:结果|数据|页面|金额|计算|显示|功能|响应|操作|运行|系统|返回|执行|符合|应|为|均)*(?:正确|正常|成功|预期|需求|规则|无误|待确认)[。！.!]*$/.test(value.replace(/\s/g, ''));
const compact = value => value.replace(/\s/g, '').toLowerCase();

function summary(label, total, mapped, issues, description) {
  return { label, total, mapped, count: issues.length, issues: issues.slice(0, 120), description };
}

export function auditDraft(cases) {
  const issues = [], seen = new Map();
  let mapped = 0;
  cases.forEach((item, i) => {
    const ref = '用例 ' + (i + 1) + ' · ' + item.title;
    const note = message => issues.push({ ref, message });
    const expected = item.steps.map(step => step.expected.trim()).filter(Boolean);
    if (!expected.length) note('缺少明确预期，请补充可核对的字段、数值或状态。');
    else if (expected.some(vague)) note('预期表述宽泛，请用具体数值、文案或控件状态替换。');
    else mapped++;
    if (!item.precondition?.trim()) note('请确认是否需要登录、初始数据或其他前置条件。');
    const key = JSON.stringify([item.module, item.precondition, ...item.steps.map(s => [compact(s.action), compact(s.expected)])]);
    if (seen.has(key)) note('与用例 ' + seen.get(key) + ' 的前置条件、操作和预期重复，请核对。');
    else seen.set(key, i + 1);
    if (item.steps.some(step => /删除|清空|发布|支付|提交订单|批量修改/.test(step.action)))
      note('可能变更数据，请核对测试环境和恢复方式。');
  });
  return summary('有具体预期的用例', cases.length, mapped, issues, '按用例检查预期、重复步骤和前置条件。未核对需求全文，不能据此推断需求覆盖率。');
}

// Match each assertion to at most one numbered expectation. The mapping is a
// traceability check, not a claim that an arbitrary business rule is correct.
function matches(step, expected, explicit) {
  if (vague(expected)) return false;
  if (step.action === 'request' && !step.check) {
    const status = /(?:HTTP|状态码|响应码)\s*[:：为=]?\s*(\d{3})/i.exec(expected);
    return !!status && +status[1] === step.status && !/字段|错误码|响应体|金额|内容|返回值/.test(expected);
  }
  if (step.action === 'visible') return explicit && /可见|显示|展示|存在|出现/.test(expected)
    && !/不可见|不显示|不存在|不出现|隐藏|\d/.test(expected);
  if (['enabled', 'editable', 'readonly'].includes(step.action)) {
    if (!explicit) return false;
    if (step.action === 'enabled') {
      if (/禁用|不可用|不可点击|置灰/.test(expected)) return !step.expected;
      return /可用|启用|可点击/.test(expected) && step.expected;
    }
    const readOnly = step.action === 'readonly' ? step.expected : !step.expected;
    if (/非只读|不是只读/.test(expected)) return !readOnly;
    if (/只读|不可编辑|不可修改|不可输入|无法编辑/.test(expected)) return readOnly;
    return /可编辑|可输入|可修改/.test(expected) && !readOnly;
  }
  const value = step.action === 'request' ? step.check?.equals : step.expected;
  const literal = String(value ?? '').trim();
  const numbers = expected.match(/[-+]?\d+(?:\.\d+)?/g) ?? [];
  const wantedStatus = /HTTP\s*(\d{3})/i.exec(expected);
  if (step.action === 'request' && wantedStatus && +wantedStatus[1] !== step.status) return false;
  const code = /(?:错误码|业务码)\s*[:：为=]?\s*([A-Z_\d-]+)/i.exec(expected);
  if (code && step.action === 'request' && code[1] !== literal) return false;
  const quoted = /[“「"]([^”」"]+)[”」"]/.exec(expected);
  if (quoted && ['text', 'value'].includes(step.action) && !literal.includes(quoted[1]) && !expected.includes(literal)) return false;
  if (numbers.length && /^[-+]?\d+(?:\.\d+)?$/.test(literal)) return numbers.includes(literal);
  if (numbers.length && ['text', 'value', 'texts'].includes(step.action)
      && !numbers.some(num => (literal.match(/[-+]?\d+(?:\.\d+)?/g) ?? []).includes(num))) return false;
  return explicit || (literal.length > 1 && compact(expected).includes(compact(literal)));
}

export function checkAssertions(item) {
  const expected = item.expectedResults ?? [];
  const links = expected.map(() => []);
  const notes = [];
  if (!item.blocked) item.steps.forEach((step, i) => {
    if (!hasAssertion({ steps: [step] })) return;
    const explicit = step.expectation != null;
    const indexes = explicit ? [step.expectation - 1] : expected.map((_, idx) => idx);
    const candidates = indexes.filter(idx => expected[idx] && matches(step, expected[idx], explicit));
    if (candidates.length === 1) links[candidates[0]].push(i + 1);
    else if (explicit) notes.push('步骤 ' + (i + 1) + ' 的断言与预期 ' + step.expectation + ' 不匹配，请核对编号、值或断言类型。');
  });
  expected.forEach((value, idx) => {
    if (!links[idx].length) notes.push('预期 ' + (idx + 1) + ' 缺少对应断言 · ' + value);
  });
  return { notes, links };
}

export function auditPlan(plan) {
  const issues = [];
  let total = 0, mapped = 0;
  plan.cases.forEach((item, i) => {
    const { notes, links } = checkAssertions(item);
    total += links.length;
    mapped += links.filter(row => row.length).length;
    const ref = '用例 ' + (i + 1) + ' · ' + item.title;
    if (item.blocked) notes.unshift('暂不可执行 · ' + item.blocked);
    else if (item.incompleteExpected || !hasAssertion(item)) notes.push('仅能记录观察，需人工判定。');
    if (item.steps.some(step => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(step.method)))
      notes.push('含可能写入数据的请求，请核对方法、用途和运行环境。');
    for (const message of notes) issues.push({ ref, message });
  });
  return summary('预期已关联断言', total, mapped, issues, '按每条非空预期核对断言。缺失或不匹配时，即使脚本运行成功也会标为待人工核对。关联不代表业务逻辑正确。');
}

export function auditConversation(run, pendingRetests = []) {
  const { checklist, steps } = run.exploration;
  const observed = new Set(steps.filter(step => step.snapshot).map(step => step.id));
  const issues = [];
  let mapped = 0;
  for (const rule of checklist) {
    const ref = [rule.module, rule.id, rule.title].filter(Boolean).join(' · ');
    let message = '';
    if (rule.blockedReason) message = '受阻 · ' + rule.blockedReason;
    else if (!rule.basis?.reference || !rule.expected) message = '补充明确预期及独立依据后再判断。';
    else if (rule.evidence && rule.evidence.runId !== run.id) message = '仅有历史证据，请在本轮重新操作并核对。';
    else if (!['passed', 'suspected'].includes(rule.status) || !rule.evidence?.steps?.some(id => observed.has(id))) message = '尚无本轮可判定的页面证据。';
    else {
      mapped++;
      if (pendingRetests.includes(rule.id)) message = '有疑点，请按原条件复测并保留新证据。';
    }
    if (message) issues.push({ ref, message });
  }
  if (!checklist.length) issues.push({ ref: '核对清单', message: '本轮未建立规则，请提供验收条件或预期结果。' });
  return summary('有本轮判定证据的规则', checklist.length, mapped, issues, '要求有独立依据、明确预期和本轮页面观察。疑似问题也计入有证据的规则。');
}

export function regressionDraft(run, ruleId) {
  if (run.testMode !== 'conversation' || run.state !== 'complete' || !run.exploration) throw new Error('请先完成对话测试。');
  const findings = ruleId === undefined ? run.exploration.findings
    : run.exploration.findings.filter(item => item.ruleId === ruleId && /^R[1-9]\d{0,8}$/.test(ruleId)).slice(-1);
  const cases = findings.flatMap(finding => {
    if (!['passed', 'suspected'].includes(finding.kind) || !finding.expected || !finding.basis
      || !finding.reproduction?.length || !finding.evidence?.some(id => run.exploration.steps.some(step => step.id === id && step.snapshot))) return [];
    return [{ title: (finding.module ? '【' + finding.module + '】' + finding.title : finding.title).slice(0, 1500), precondition: finding.condition || '',
      comment: ('来源 ' + (finding.ruleId || '') + ' · ' + finding.basis).slice(0, 1500),
      steps: finding.reproduction.map((action, index) => ({ action, expected: index === finding.reproduction.length - 1 ? finding.expected : '' })) }];
  });
  if (!cases.length) throw new Error('本轮还没有具备明确预期、独立依据和复现步骤的发现。');
  return draftSchema.parse({ root_title: '对话回归 · ' + run.title.slice(0, 120),
    modules: [{ title: '对话回归', categories: [{ title: '复现与核对', cases }] }] });
}
