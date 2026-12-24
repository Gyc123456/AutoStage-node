import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateExploration } from './exploration-modules.mjs';
import { explainFinding, timeRowCounts } from './finding-explanation.mjs';
import { ruleDetails } from './shared/report-data.mjs';
import { addReportPage, reportEntry } from './report-html.mjs';
import AdmZip from 'adm-zip';

function inputRecord(value, kind = 'suspected') {
  const field = { id: 'c2', type: 'text', row: '2026-08-01 05:00:00', column: '入库流量 (m³/s)', value };
  const snapshot = { title: '计划 - 业务系统', text: '小时计划数据\n日期: 2026-08-01\n存在未保存修改',
    controls: [field, { label: '保存修改', disabled: false }] };
  const steps = [
    { id: 3, tool: 'fill', target: 'c2', value, snapshot },
    { id: 4, tool: 'press', target: 'c2', value: 'Tab', snapshot }
  ];
  const finding = { title: '输入检查', kind, ruleId: 'R81', evidence: [4], recordedAt: 5,
    actual: '输入框保留' + value + '，未见错误提示，未点击保存修改。', reproduction: [] };
  return { steps, finding };
}

test('输入检查按实际行和列解释操作，明确异常只出现在编辑阶段', () => {
  for (const value of ['-3', 'xyz', '5.20', '0']) {
    const valid = value === '0' || value === '5.20';
    const { steps, finding } = inputRecord(value, valid ? 'passed' : 'suspected');
    const answer = explainFinding(finding, new Map(steps.map(step => [step.id, step])));
    assert.ok(answer.title.includes(value));
    assert.match(answer.title, valid ? /保留|仍显示/ : /没有提示输入有误/);
    assert.match(answer.detail, /2026-08-01 05:00.*入库流量.*Tab 键离开输入框/);
    assert.match(answer.scope, /保存/);
    assert.doesNotMatch(JSON.stringify(answer), /同框|草稿|失焦|无效反馈|持久化/);
  }
});

test('输入框身份或实际值不一致时不推测结果，不在摘要中复制验证码', () => {
  for (const patch of [{ column: '短信验证码' }, { value: '' }, { type: 'password' }]) {
    const { steps, finding } = inputRecord('abc');
    const final = steps[1];
    final.snapshot = { ...final.snapshot, controls: [{ ...final.snapshot.controls[0], ...patch }] };
    if (patch.type || patch.column) Object.assign(steps[0].snapshot.controls[0], patch);
    assert.equal(explainFinding(finding, new Map(steps.map(step => [step.id, step]))), undefined);
  }
});

test('按同一个快照中的表格行统计，保留原始计数，摘要、清单和 HTML 展示更正及其依据', () => {
  const text = '统计明细\n日期: 2026-08-09\n时间\t金额\n' +
    ['07','08','08','09','09'].map(hour => '2026-08-09 ' + hour + ':00:00\t100').join('\n');
  const summary = '观察项：R45：3行仅2个时间戳。';
  const finding = { ruleId: 'R45', kind: 'observation', title: '时间标识', recordedAt: 12, evidence: [11],
    reproduction: [], actual: '共3行，仅使用2个不同时间戳，重复时间无法区分。' };
  const rule = { id: 'R45', title: '时间标识', status: 'observation', recordedAt: 12,
    actual: finding.actual, evidence: { runId: 'current', steps: [11] } };
  const run = { id: 'current', executionMode: 'exploration', exploration: {
    steps: [{ id: 11, snapshot: { text, title: '报表', controls: [], truncated: true } }],
    findings: [finding], checklist: [rule], summary, uncovered: [], questions: [] } };
  const ex = annotateExploration(run).exploration;
  assert.equal(ex.summary, summary);
  assert.equal(ex.findings[0].actual, finding.actual);
  const item = ex.summarySections[0].items[0];
  assert.match(item.explanation.detail, /5 行记录对应 3 个不同的时间，其中 2 个时间.*08:00 有 2 行/);
  assert.match(item.explanation.correction, /重新统计/);
  assert.match(item.explanation.scope, /无法判断/);
  assert.equal(ruleDetails(rule, 'current', ex.explanations).find(f => f.label === '实际观察').value, item.explanation.detail);
  assert.equal(ruleDetails(rule, 'previous', ex.explanations).find(f => f.label === '实际观察').value, finding.actual);
  const zip = new AdmZip();
  addReportPage(zip, run);
  const html = zip.readAsText(reportEntry);
  assert.ok(html.includes(item.explanation.detail));
  assert.ok(html.includes('查看原始记录和复现步骤'));
  assert.equal(timeRowCounts(text + '\n第二张表\n' + text), undefined);
  assert.equal(timeRowCounts(text.padEnd(14000)), undefined);
  assert.equal(timeRowCounts('点击时间为 2026-08-09 07:00:00'), undefined);
});

test('一个摘要包含多项规则时，不把单项的证据当作整组结论', () => {
  const { steps, finding } = inputRecord('-3');
  const run = { id: 'current', exploration: { steps, findings: [finding], summary: '疑似缺陷：R81、R82：输入后均有问题。' } };
  const row = annotateExploration(run).exploration.summarySections[0].items[0];
  assert.equal(row.explanation, undefined);
  assert.equal(row.text, '输入后均有问题。');
});
