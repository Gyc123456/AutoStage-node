import assert from 'node:assert/strict';
import test from 'node:test';
import { summarySections } from './shared/exploration-summary.mjs';

test('整段历史摘要按类别及规则编号拆分，保留公式、日期、地址和负值', () => {
  const intro = '核查页面（http://example.test:8080/p?q=1.5），共 4 条。';
  const sections = summarySections(intro + '通过项：1) R6 1.2+3.4=4.6 MW·h。疑似缺陷：1) R1 日期：2026-12-15 12:30；2) R8 范围 0~100，接受 -5。观察项：R4 12/16 同为 21h。另注意批次变化。');
  assert.deepEqual(sections.map(s => s.kind), ['intro', 'suspected', 'passed', 'observation', 'note']);
  assert.equal(sections[0].items[0].text, intro);
  assert.deepEqual(sections[1].items, [
    { rule: 'R1', text: '日期：2026-12-15 12:30；' }, { rule: 'R8', text: '范围 0~100，接受 -5。' }
  ]);
  assert.deepEqual(sections[2].items, [{ rule: 'R6', text: '1.2+3.4=4.6 MW·h。' }]);
  assert.equal(sections[3].items[0].rule, 'R4');
  assert.equal(sections[4].items[0].text, '另注意批次变化。');
});

test('重复标题、独立标题和逐行列表都能合并，非列表文字仍按原段显示', () => {
  const inline = summarySections('测试结果：1) 通过项：输入正确。2) 疑似缺陷：值为 21.718。3) 疑似缺陷：无法核对。4) 观察项：待确认。');
  assert.equal(inline[1].items.length, 2);
  assert.equal(inline[2].items[0].text, '输入正确。');
  const lines = summarySections('疑似缺陷：\nR1 保存失败\nR2：返回为空\n**通过项**：\n- R3 已显示\n观察项：\n（1）暂无依据');
  assert.deepEqual(lines.map(s => s.items.map(i => i.rule)), [['R1', 'R2'], ['R3'], [undefined]]);
  const plain = '未提交表单。偏差为 10.6，阈值：1.25。<b>说明</b>';
  assert.equal(summarySections(plain)[0].items[0].text, plain);
  assert.deepEqual(summarySections('1) 检查输入；2) 检查输出。')[0].items, [{ text: '1) 检查输入；' }, { text: '2) 检查输出。' }]);
  assert.deepEqual(summarySections(''), []);
});
