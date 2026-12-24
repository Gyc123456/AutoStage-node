import assert from 'node:assert/strict';
import test from 'node:test';
import { annotateExploration, pageModule } from './exploration-modules.mjs';
import { documentActivity, explorationActivity } from './live-actions.mjs';
import { watchRun } from './live.mjs';

test('旧记录根据真实证据归属模块，拆分跨模块编号，保留原始摘要和复测证据', () => {
  const summary = '核对两个模块。\n疑似缺陷：\nR1、R3：输入错误。\n通过项：\nR2（更正）、R4～R6：核对通过。';
  const run = { id: 'current', exploration: {
    summary, steps: [{ id: 1, snapshot: { title: '首页 - 示例管理平台' } }, { id: 5, snapshot: { title: '仿真运行 - 示例管理平台' } }],
    findings: [
      { kind: 'suspected', ruleId: 'R1', evidence: [1] },
      { kind: 'suspected', ruleId: 'R3', evidence: [5] },
      { kind: 'suspected', ruleId: 'R3', evidence: [5] },
      { kind: 'passed', ruleId: 'R2', evidence: [1] },
      ...[4, 5, 6].map(n => ({ kind: 'passed', ruleId: 'R' + n, evidence: [5] }))
    ],
    checklist: [{ id: 'R3', evidence: { runId: 'current', steps: [5] } }, { id: 'R7', evidence: { runId: 'old', steps: [1] } }]
  } };
  const ex = annotateExploration(run).exploration;
  assert.equal(ex.summary, summary);
  assert.equal(ex.checklist[0].module, '仿真运行');
  assert.equal(ex.checklist[1].module, undefined);
  assert.deepEqual(ex.summarySections[1].items[0].locations, [{ module: '首页', rules: ['R1'] }, { module: '仿真运行', rules: ['R3'] }]);
  assert.equal(ex.summarySections[1].items[0].text, '输入错误。');
  assert.deepEqual(ex.summarySections[2].items[0].locations[1], { module: '仿真运行', rules: ['R4', 'R5', 'R6'] });
  assert.equal(ex.findings.length, 7);
});

test('优先取实际导航，缺少标题时脱敏路由，不用其他观察猜测无证据的问题', () => {
  assert.equal(pageModule({ module: '管理 / 库存', title: '首页' }), '管理 / 库存');
  assert.equal(pageModule({ url: 'https://test.invalid/#/report?key=hidden' }), '/report');
  assert.equal(pageModule({}), '模块待确认');
  const ex = annotateExploration({ id: 'id', exploration: {
    steps: [{ id: 1, snapshot: { title: '示例' } }],
    findings: [{ kind: 'suspected', ruleId: 'R2', evidence: [3] }],
    summary: '疑似缺陷：R2 数据无法读取'
  } }).exploration;
  assert.equal(ex.findings[0].module, '模块待确认');
  assert.equal(ex.summarySections[0].items[0].locations[0].module, '模块待确认');
});

test('实时步骤显示表格行列、动作和目的，等待下一次决策期间仍能看到前一步', () => {
  const session = watchRun('labels', 'owner');
  try {
    const snapshot = { title: '仿真运行', controls: [{ id: 'c8', tag: 'input', row: '12月22日', column: '计划发电量' }] };
    const item = explorationActivity({ tool: 'fill', target: 'c8', value: 'private-value', reason: '检查失焦后的范围提示' }, snapshot, [], 2);
    assert.match(item.action, /12月22日 · 计划发电量/);
    assert.equal(item.reason, '检查失焦后的范围提示');
    assert.ok(!JSON.stringify(item).includes('private-value'));
    session.update({ type: 'activity', activity: item });
    session.update({ type: 'completed', activity: item, outcome: '已执行' });
    session.update({ type: 'activity', activity: { action: '等待决策' } });
    assert.equal(session.control('status').recent[0].module, '仿真运行');
    session.update({ type: 'arrive', sensitive: true, activity: item });
    assert.equal(session.control('status').activity, undefined);
    assert.deepEqual(session.control('status').recent, []);
    const doc = documentActivity({ action: 'fill', selector: '#password', value: 'private-value' }, 1, '登录', '确认');
    assert.equal(doc.action, '检查验证控件');
    assert.ok(!JSON.stringify(doc).includes('private-value'));
  } finally { session.close(); }
});
