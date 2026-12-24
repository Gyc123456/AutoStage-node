import { hasAssertion } from '../plan.mjs';
import { checkAssertions } from '../audit.mjs';
import { stepDescription } from '../report-text.mjs';

export function reportSpecs(report) {
  const specs = [];
  function visit(suite) {
    specs.push(...(suite.specs ?? []));
    for (const nested of suite.suites ?? []) visit(nested);
  }
  for (const suite of report.suites ?? []) visit(suite);
  return specs;
}

export function expectations(item) {
  if (item.expectedResults?.length) return item.expectedResults;
  return (item.steps ?? []).flatMap(step => {
    if (['visible', 'text', 'value', 'readonly', 'editable', 'enabled', 'count', 'texts'].includes(step.action)) return [stepDescription(step)];
    if (step.action === 'request') return [
      ...(step.status !== undefined ? [`${step.method} ${step.path} 应返回 HTTP ${step.status}`] : []),
      ...(step.check ? [`响应 ${step.check.field} 应为 ${JSON.stringify(step.check.equals)}`] : [])
    ];
    return [];
  });
}

export function mapResults(report, plan, custom = false) {
  const specs = reportSpecs(report);
  const entries = custom ? specs.map((spec, specIndex) => {
    const index = Number(/^\[(\d+)\]/.exec(spec.title)?.[1]) - 1;
    const matching = plan.cases.filter(item => item.title === spec.title);
    const original = index >= 0 ? plan.cases[index] : matching.length === 1 ? matching[0] : undefined;
    return { item: original ?? { module: '上传脚本', category: '自定义用例', steps: [] }, spec, specIndex };
  }) : plan.cases.map((item, index) => {
    const specIndex = specs.findIndex(spec => Number(/^\[(\d+)\]/.exec(spec.title)?.[1]) === index + 1);
    return { item, spec: specs[specIndex], specIndex };
  });
  return entries.map(({ item, spec, specIndex }) => {
    const test = spec?.tests?.[0];
    const result = test?.results?.at(-1);
    const hasExpectStep = steps => (steps ?? []).some(step => step.category === 'expect' || hasExpectStep(step.steps));
    let status = 'blocked';
    const mapping = custom ? undefined : checkAssertions(item);
    if (custom) {
      if (result?.status === 'passed') status = (hasExpectStep(result.steps) || test.annotations?.some(item => item.type === 'autostage-has-assertion')) ? 'passed' : 'pending';
      else if (['failed', 'timedOut'].includes(result?.status)) status = 'failed';
    } else if (!item.blocked && result?.status === 'passed') {
      status = item.incompleteExpected || !hasAssertion(item) || mapping.notes.length ? 'pending' : 'passed';
    } else if (!item.blocked && test?.annotations?.some(annotation => annotation.type === 'autostage-assertion-failed')) status = 'failed';
    const observations = (result?.attachments ?? []).flatMap(attachment => {
      if (!attachment.name?.startsWith('观察值') || typeof attachment.body !== 'string') return [];
      try { return [JSON.parse(Buffer.from(attachment.body, 'base64').toString('utf8'))]; } catch { return []; }
    });
    return {
      module: item.module, category: item.category, title: custom ? spec.title : item.title,
      expectedResults: expectations(item), expectationSource: custom ? '原确认用例期望（上传脚本的断言可能已修改）' : '用例期望',
      evidenceNotes: (result?.attachments ?? []).filter(attachment => attachment.name?.startsWith('截图说明') && typeof attachment.body === 'string')
        .map(attachment => attachment.name + '：' + Buffer.from(attachment.body, 'base64').toString('utf8').slice(0, 400)),
      status, specIndex, duration: result?.duration ?? 0, observations,
      assertionLinks: mapping?.links,
      reason: (!custom && item.blocked) || result?.error?.message?.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 2200)
        || (status === 'pending' && mapping?.notes.join('\n')) || undefined
    };
  });
}
