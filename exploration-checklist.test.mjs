import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import AdmZip from 'adm-zip';
import { applyChecklistDecision } from './exploration-checklist.mjs';
import { checklistSummary, controlActivity, repeatedUnchangedControlSteps } from './shared/report-data.mjs';
import { explorationEvidenceLines, explorationLevels, explorationProgress, levelSummary } from './shared/exploration-levels.mjs';
import { blockedActionReason, evidenceAdvice } from './exploration-strategy.mjs';

const storage = await mkdtemp(join(tmpdir(), 'autostage-checklist-'));
const previousStorage = process.env.AUTOSTAGE_STORAGE;
process.env.AUTOSTAGE_STORAGE = storage;
const { explorationDecision } = await import('./exploration.mjs');
const { conversationInput, testConversation } = await import('./conversation.mjs');
const { getRun, history, runPath } = await import('./runner/jobs.mjs');
if (previousStorage === undefined) delete process.env.AUTOSTAGE_STORAGE;
else process.env.AUTOSTAGE_STORAGE = previousStorage;
after(async () => {
  assert.equal(dirname(resolve(storage)), resolve(tmpdir()));
  assert.ok(basename(storage).startsWith('autostage-checklist-'));
  await rm(storage, { recursive: true, force: true });
});

const amount = { id: 'R1', title: '试算金额', condition: '面积 12，单价 2', expected: '24.00',
  basis: { type: 'formula', reference: '需求第 1 条，金额等于面积乘单价' } };
const zero = { id: 'R2', title: '零面积提示', condition: '面积 0', expected: '范围提示',
  basis: { type: 'requirement', reference: '需求第 2 条' }, blockedReason: '留待下一轮用零值核对' };
const record = { tool: 'record', ruleId: 'R1', reason: '核对试算金额', finding: {
  kind: 'passed', title: '金额核对', actual: '24.00', reproduction: ['输入面积 12'], evidence: [2]
} };

test('两种探索级别不设决策上限，旧报告保留历史选择、决策上限和证据评级', () => {
  assert.deepEqual(Object.values(explorationLevels).map(item => [item.label, item.maxDecisions]), [
    ['探索测试', undefined], ['深度探索', undefined]
  ]);
  const legacy = { id: 'old', exploration: { level: 'enhanced', maxDecisions: 60, evidenceLevel: 'enhanced',
    steps: [{ id: 1 }, { id: 2 }], checklist: [], findings: [] } };
  assert.match(levelSummary(legacy), /历史增强档.*1 \/ 60/);
  assert.match(explorationEvidenceLines(legacy)[0], /证据等级 · 历史增强档/);
  assert.equal(evidenceAdvice(legacy), '');
});

test('验证规则只凭本轮观察及独立依据结案，无效决策不部分更新，条件变更后重新核对', () => {
  const steps = [{ id: 1 }, { id: 2, snapshot: { text: '24.00' } }];
  const apply = (list, decision) => applyChecklistDecision(list, explorationDecision.parse({ reason: '核对', ...decision }), 'current', steps);
  const { checklist } = apply([], { ...record, ruleUpdates: [amount] });
  assert.equal(checklist[0].status, 'passed');
  assert.deepEqual(checklist[0].evidence, { runId: 'current', steps: [2] });
  assert.deepEqual(apply(checklist, { tool: 'observe', ruleUpdates: [amount] }).checklist, checklist);
  assert.throws(() => apply(checklist, { ...record, ruleUpdates: [zero], finding: { ...record.finding, evidence: [1] } }), /本轮真实/);
  assert.throws(() => apply(checklist, { ...record, ruleId: 'R8', ruleUpdates: [zero] }), /未知规则/);
  assert.equal(checklist.length, 1);
  const changed = apply(checklist, { tool: 'observe', ruleUpdates: [{ id: 'R1', condition: '面积 5', expected: '10.00', basis: null }] }).checklist;
  assert.equal(changed[0].status, 'pending');
  assert.equal(changed[0].evidence, undefined);
  assert.throws(() => apply(changed, record), /独立依据/);
  const observed = apply(changed, { ...record, finding: { ...record.finding, kind: 'observation' } });
  assert.equal(observed.checklist[0].status, 'observation');
  assert.equal(checklist[0].status, 'passed');
});

test('重复操作按控件、输入和前后页面观察计数', () => {
  const page = { text: '24.00' }, other = { text: '0.00' };
  const click = { tool: 'click', target: 'c1', snapshot: page };
  const steps = [{ tool: 'observe', snapshot: page }, click, { tool: 'record' }, click,
    { ...click, target: 'c2' }, { ...click, error: '未完成' }, { ...click, snapshot: other }, click,
    { tool: 'fill', target: 'c1', value: '12', snapshot: page }, { tool: 'fill', target: 'c1', value: '13', snapshot: page }];
  assert.deepEqual(repeatedUnchangedControlSteps(steps.map((step, i) => ({ ...step, id: i + 1 }))), [4]);
  const stalled = controlActivity(steps.slice(0, 4).map((step, i) => ({ ...step, id: i + 1 })));
  assert.match(blockedActionReason(stalled.blocked, click, { controls: [{ id: 'c8', role: 'option' }] }), /c8/);
  assert.match(blockedActionReason(stalled.blocked, { ...click, value: '' }, { controls: [] }), /已跳过/);
  assert.equal(blockedActionReason(stalled.blocked, { ...click, target: 'c2' }, page), '');
  assert.deepEqual(controlActivity(steps).blocked, []);
});

test('对照必须关联真实基准，有两次本轮观察及中间操作，复测必须重新执行', () => {
  const variant = { ...zero, blockedReason: '', comparison: { type: 'boundary', baseId: 'R1', hypothesis: '面积降到零应显示提示' } };
  const steps = [{ id: 1, tool: 'observe', snapshot: {} }, { id: 2, tool: 'fill', ruleId: 'R1', snapshot: {} },
    { id: 3, tool: 'record', ruleId: 'R1' }];
  const apply = (rules, decision) => applyChecklistDecision(rules, explorationDecision.parse(decision), 'now', steps, 'deep');
  const { checklist } = apply([], { ...record, ruleUpdates: [variant, amount] });
  assert.throws(() => apply([], { ...record, ruleUpdates: [variant] }), /尚未登记/);
  assert.throws(() => apply(checklist, { ...record, ruleUpdates: [{ id: 'R1', comparison: { ...variant.comparison, baseId: 'R2' } }] }), /循环/);
  const suspect = { ...record, ruleId: 'R2', finding: { ...record.finding, kind: 'suspected', actual: '0.00' } };
  const run = { id: 'now', exploration: { steps, level: 'deep', checklist: apply(checklist, suspect).checklist, findings: [] } };
  assert.deepEqual(explorationProgress(run).pendingComparisons, ['R2']);
  steps.push({ id: 4, tool: 'fill', ruleId: 'R2', snapshot: {} }, { id: 5, tool: 'record', ruleId: 'R2' });
  suspect.finding.evidence = [4];
  run.exploration.checklist = apply(checklist, suspect).checklist;
  assert.equal(explorationProgress(run).evidenceLevel, 'standard', '页面观察未变，不能算作对照');
  steps[3].snapshot = { text: '0.00' };
  assert.equal(explorationProgress(run).comparisons.length, 1);
  assert.deepEqual(explorationProgress({ ...run, id: 'next' }).comparisons, []);
  assert.equal(explorationProgress({ ...run, id: 'next' }).evidenceLevel, null);
  assert.equal(explorationProgress(run).evidenceLevel, 'standard');
  assert.match(explorationEvidenceLines(run)[0], /证据等级 · 探索测试.*完成 1 组对照/);
  assert.match(evidenceAdvice(run), /复测 R2/);
  steps.push({ id: 6, tool: 'observe', snapshot: {} });
  suspect.finding.evidence = [6];
  assert.throws(() => apply(run.exploration.checklist, suspect), /重新操作/);
  steps.push({ id: 7, tool: 'fill', ruleId: 'R2', snapshot: { text: '0.00' } }, { id: 8, tool: 'record', ruleId: 'R2' });
  suspect.finding.evidence = [7];
  const retested = apply(run.exploration.checklist, suspect);
  run.exploration.checklist = retested.checklist;
  run.exploration.findings.push({ ...retested.finding, recordedAt: 8 });
  assert.deepEqual(retested.finding.retestOf, { runId: 'now', steps: [4] });
  assert.deepEqual(explorationProgress(run).pendingRetests, []);
  assert.equal(explorationProgress(run).evidenceLevel, 'deep');
});

test('两类对照可达到深度探索，重复同类或尚未复测疑点时仍评为探索测试', () => {
  const steps = ['12', '0', '12 + 优惠'].map((value, index) => ({
    tool: 'fill', id: index + 1, ruleId: 'R' + (index + 1), snapshot: { value }
  }));
  const checklist = steps.map(step => ({
    ...amount, id: step.ruleId, condition: step.snapshot.value, status: 'passed',
    evidence: { runId: 'now', steps: [step.id] },
    comparison: step.id === 1 ? undefined : { type: 'boundary', baseId: 'R1', hypothesis: '改变条件后重新计算' }
  }));
  const run = { id: 'now', exploration: { level: 'deep', steps, checklist, findings: [] } };
  assert.equal(explorationProgress(run).evidenceLevel, 'standard');
  assert.match(evidenceAdvice(run), /另一类对照/);
  assert.equal(evidenceAdvice({ ...run, exploration: { ...run.exploration, level: 'standard' } }), '');
  checklist[2].comparison.type = 'linkage';
  assert.equal(explorationProgress(run).evidenceLevel, 'deep');
  assert.equal(evidenceAdvice(run), '');
  const copy = structuredClone(run);
  copy.exploration.steps[1].ruleId = 'R1';
  copy.exploration.checklist[2].evidence.steps = [2];
  assert.equal(explorationProgress(copy).evidenceLevel, 'standard', '同一对观察加上两种标签不能提升等级');
  checklist[2].status = 'suspected';
  assert.equal(explorationProgress(run).evidenceLevel, 'standard');
  assert.match(evidenceAdvice(run), /复测 R3/);
});

test('对话入口在真实浏览器中补测，清单跨过十步历史窗口，旧报告与本轮证据分别归属原运行', async t => {
  const contexts = [];
  const decisions = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/model') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<label>面积<input type="number" oninput="document.querySelector(\'output\').textContent=(this.value*2).toFixed(2)"></label><output></output>');
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(JSON.parse(body).messages[1].content);
    if (!payload.pageContext) {
      const { current } = JSON.parse(payload.manual);
      return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intent: 'standard', request: current }) } }] }));
    }
    contexts.push({ ...JSON.parse(payload.manual), page: payload.pageContext.text });
    const next = decisions.shift();
    if (!next) { res.writeHead(400); return res.end(); }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(next) } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const ai = { mode: 'live', model: 'fixture', key: 'fixture', endpoint: url + 'model' };
  const legacyId = randomUUID();
  await mkdir(runPath(legacyId, ''));
  await writeFile(runPath(legacyId, 'run.json'), JSON.stringify({ id: legacyId, testMode: 'conversation', state: 'complete',
    conversation: { targetURL: url }, exploration: { findings: [], summary: '旧报告', uncovered: ['零面积'], questions: [] } }));
  const messages = [{ role: 'user', content: '按需求试算面积，先用面积 12，随后补测零值。' }];
  const files = [{ name: '需求.txt', kind: 'requirements', data: Buffer.from('1. 金额等于面积乘单价 2。\n2. 零面积应显示范围提示。').toString('base64'), messageIndex: 0 }];
  async function runRound(previousRunId, explorationLevel) {
    const { run } = await testConversation(conversationInput({ url, previousRunId, ai, messages, files, explorationLevel }), ai);
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const saved = await getRun(run.id);
      if (saved.state !== 'running') {
        assert.equal(saved.state, 'complete', saved.error);
        assert.equal(saved.exploration.termination, 'finished', JSON.stringify(saved.exploration.steps.at(-1)));
        return saved;
      }
      await delay(50);
    }
    assert.fail('探索未在限定时间内结束');
  }
  decisions.push({ tool: 'fill', target: 'c1', value: '12', reason: '填写面积', ruleId: 'R1', ruleUpdates: [amount, zero] }, record);
  // Read ten excerpts to push the original observation and finding out of the short history.
  for (let offset = 0; offset < 10; offset++) decisions.push({ tool: 'read_file', file: 1, offset, reason: '查阅规则资料' });
  decisions.push({ tool: 'finish', reason: '完成首轮', summary: '已核对面积 12' });
  const first = await runRound(legacyId);
  assert.match(levelSummary(first), /^探索测试 · 已用 13 次决策/);
  assert.equal(contexts[0].progress, undefined);
  assert.equal(contexts[0].blockedActions, undefined);
  assert.deepEqual(contexts[0].checklist, []);
  assert.equal(contexts[0].previous.summary, '旧报告');
  assert.equal(contexts[0].remainingTurns, undefined);
  assert.match(contexts[1].page, /24\.00/);
  assert.ok(contexts.at(-1).history.every(step => step.id > 3));
  assert.deepEqual(contexts.at(-1).checklist, first.exploration.checklist);
  assert.deepEqual(first.exploration.checklist.map(rule => rule.status), ['passed', 'blocked']);
  assert.ok(first.exploration.uncovered.some(item => item.includes('R2')));

  contexts.length = 0;
  messages.push({ role: 'user', content: '现在补测零面积' });
  decisions.push({ tool: 'fill', target: 'c1', value: '0', reason: '补测零值', ruleId: 'R2', ruleUpdates: [{ id: 'R2', blockedReason: '' }] },
    { tool: 'record', reason: '核对零值提示', ruleId: 'R2', finding: { title: '零值仍显示金额', kind: 'suspected',
      actual: '0.00', reproduction: ['输入面积 0'], evidence: [2] } }, { tool: 'finish', reason: '完成补测', summary: '零面积需复核' });
  const next = await runRound(first.id);
  assert.equal(contexts[0].remainingTurns, undefined);
  assert.deepEqual(contexts[0].checklist, first.exploration.checklist);
  assert.match(contexts[1].page, /0\.00/);
  assert.deepEqual(next.exploration.checklist.map(rule => rule.evidence),
    [{ runId: first.id, steps: [2] }, { runId: next.id, steps: [2] }]);
  assert.equal(next.exploration.findings.length, 1);
  assert.match(checklistSummary(next), /本轮有据核对 1 条/);
  assert.deepEqual(next.exploration.uncovered, []);
  const zip = new AdmZip(await readFile(runPath(next.id, 'report.zip')));
  const report = zip.readAsText('测试报告.html');
  assert.match(report, /业务规则验证清单/);
  assert.ok(report.includes('历史记录 ' + first.id + ' · 第 2 步'));
  assert.match(report, /本轮 · 第 2 步/);
  assert.match(report, /需求第 2 条/);
  assert.deepEqual(JSON.parse(zip.readAsText('autostage-summary.json')).exploration.checklist, next.exploration.checklist);
  contexts.length = 0;
  messages.push({ role: 'user', content: '复测零值并与原先的正常值对照。' });
  const normal = { ...amount, id: 'R3', comparison: { type: 'boundary', baseId: 'R2', hypothesis: '正常面积应该显示金额' } };
  const fillZero = { tool: 'fill', target: 'c1', value: '0', reason: '复测零值', ruleId: 'R2' };
  decisions.push(fillZero, { ...record, ruleId: 'R2', finding: { ...record.finding, title: '零值提示仍缺失', actual: '0.00', kind: 'suspected' } },
    { tool: 'fill', target: 'c1', value: '12', reason: '改用正常值', ruleId: 'R3', ruleUpdates: [normal] },
    { ...record, ruleId: 'R3', finding: { ...record.finding, evidence: [4] } },
    { tool: 'finish', reason: '结束', summary: '正常输入与零值已对照' });
  const deep = await runRound(next.id, 'deep');
  assert.equal(contexts[0].remainingTurns, undefined);
  assert.deepEqual(contexts[0].progress.pendingRetests, ['R2']);
  assert.equal(contexts[3].history.at(-1).tool, 'fill');
  assert.deepEqual(contexts.at(-1).progress.comparisons, [{ baseId: 'R2', ruleId: 'R3', baseStep: 2, testStep: 4 }]);
  const deepReport = new AdmZip(await readFile(runPath(deep.id, 'report.zip'))).readAsText('测试报告.html');
  assert.match(deepReport, /深度探索 · 已用 5 次决策/);
  assert.match(deepReport, /本轮证据等级 · 深度探索/);
  assert.doesNotMatch(deepReport, /L[123] |增强探索|普通探索/);
  assert.match(deepReport, /完成 1 组对照，复测 1 次/);
  assert.ok(deepReport.includes(next.id));
  const deepHistory = (await history()).find(item => item.id === deep.id);
  assert.equal(deepHistory.explorationLevel, 'deep');
  assert.equal(deepHistory.evidenceLevel, 'deep');
  contexts.length = 0;
  const click = { tool: 'click', reason: '检查输入框响应', target: 'c1' };
  decisions.push(click, click, click, { tool: 'finish', reason: '结束', summary: '输入框无变化', uncovered: ['缺少可验证的对照'] });
  const retry = await runRound(deep.id, 'deep');
  assert.equal(contexts[0].remainingTurns, undefined);
  assert.equal(retry.exploration.steps[3].skipped, true);
  assert.equal(retry.exploration.steps[3].snapshot, undefined);
  assert.equal(explorationProgress(retry).evidenceLevel, null);
  assert.equal((await history()).find(item => item.id === retry.id).evidenceLevel, null);
  assert.equal(contexts.at(-1).observationStep, 3);
  assert.deepEqual(contexts.at(-1).blockedActions[0].steps, [2, 3]);
  assert.equal(decisions.length, 0);
});
