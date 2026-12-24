import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { tokenMeter, updateBudget, BudgetReached } from './exploration-budget.mjs';
import { conversationIntent } from './shared/conversation-intent.mjs';
import { levelSummary } from './shared/exploration-levels.mjs';

const storage = await mkdtemp(join(tmpdir(), 'autostage-adaptive-'));
const original = process.env.AUTOSTAGE_STORAGE;
process.env.AUTOSTAGE_STORAGE = storage;
const { explore } = await import('./exploration.mjs');
const { conversationInput, testConversation } = await import('./conversation.mjs');
const { getConversation, prepareTurn, workspace, deleteRun } = await import('./conversation-store.mjs');
const { explorationContext } = await import('./conversation-replies.mjs');
const { regressionDraft } = await import('./audit.mjs');
if (original === undefined) delete process.env.AUTOSTAGE_STORAGE;
else process.env.AUTOSTAGE_STORAGE = original;
after(() => rm(storage, { recursive: true, force: true }));

const url = 'http://fixture.test/';
const ai = { mode: 'live', model: 'fixture', key: 'never-store-this' };
const ask = (content, fields) => conversationInput({ ai, messages: [{ role: 'user', content }], ...fields });
const rule = id => ({ id, title: id + ' 输入校验', condition: '输入负数', expected: '显示范围提示',
  basis: { type: 'requirement', reference: '需求第 2 条' }, status: 'pending' });
const record = id => ({ title: id + ' 提示', kind: 'passed', ruleId: id, actual: '显示范围提示',
  expected: '显示范围提示', basis: '需求第 2 条', reproduction: ['输入负数'], evidence: [1], recordedAt: 2 });

test('追问、修复建议、补充规则只讨论，执行请求按目标区分，明确禁止操作优先', () => {
  for (const text of ['R26是什么意思', 'R19 数据怎么算', 'R29为什么算 BUG', '这个问题怎么修复',
    '如何复测 R19', 'R26 复测后应该看什么？', '请检查这份测试报告', '上次复测结果', '不用打开页面，复测是指什么', '正确规则是每小时一行。']) {
    assert.equal(ask(text, { explorationLevel: 'deep' }).intent, 'chat', text);
  }
  assert.equal(ask('执行测试', { mode: 'chat' }).intent, 'chat');
  assert.equal(ask('不要测试，只解释 R1', { mode: 'deep' }).intent, 'chat');
  assert.equal(conversationIntent('复测 R29'), 'target');
  assert.equal(conversationIntent('只测 R26'), 'target');
  assert.equal(conversationIntent('继续测试刚才没测完的地方'), 'resume');
  assert.equal(conversationIntent('只问一下 R26 的复测情况'), 'chat');
  assert.equal(conversationIntent('R26'), 'chat');
  assert.equal(conversationIntent('报表模块上次测了吗？'), 'chat');
  assert.equal(conversationIntent('继续测试'), 'resume');
  assert.equal(conversationIntent('检查首页和仿真运行BUG'), 'auto');
  assert.equal(conversationIntent('请深度探索报表'), 'auto');
  assert.equal(conversationIntent('检查首页', 'deep'), 'deep');
  assert.equal(ask('检查页面', { url }).durationMinutes, 60);
  assert.throws(() => ask('复测 R29'), /测试网址/);
  assert.throws(() => ask('检查页面', { url, durationMinutes: 0 }), /durationMinutes/);
  assert.throws(() => ask('检查页面', { url, tokenLimit: -1 }), /tokenLimit/);
});

async function save(conversationId, order, ids, itemIds, intent = 'deep') {
  const id = randomUUID();
  const steps = [{ id: 1, snapshot: { text: '输入面积', title: '报表', url }, reason: '核对输入' }];
  const checklist = ids.map(key => ({ ...rule(key), ...(itemIds.includes(key)
    ? { status: 'passed', evidence: { runId: id, steps: [1] } } : {}) }));
  const run = { id, testMode: 'conversation', state: 'complete', baseURL: url, title: '范围核对',
    createdAt: new Date(1700000000000 + order).toISOString(), conversation: { id: conversationId, targetURL: url, scope: '核对报表' },
    exploration: { intent, level: intent === 'target' ? 'standard' : 'deep', summary: '核对完成',
      findings: itemIds.map(record), checklist, steps, uncovered: ids.filter(key => !itemIds.includes(key)).map(key => key + ' 未完成') } };
  await mkdir(join(storage, id));
  await writeFile(join(storage, id, 'run.json'), JSON.stringify(run));
  return run;
}

test('历史问答引用本对话实际证据，附件可恢复，不调用登录、不生成报告，续测合并单项进度', async t => {
  const prompts = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    prompts.push(JSON.parse(JSON.parse(raw).messages[1].content));
    res.end(JSON.stringify({ usage: { total_tokens: 123 }, choices: [{ message: { content: '{"reply":"核对完成"}' } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { ...ai, endpoint: 'http://127.0.0.1:' + server.address().port };
  const conversationId = randomUUID(), client = randomUUID();
  const discuss = (text, fields = {}) => testConversation(ask(text, { conversationId, ...fields }), config, client,
    () => assert.fail('答疑不得读取登录状态'));
  const first = await save(conversationId, 1, ['R19', 'R25', 'R26', 'R29'], ['R19', 'R25']);
  const next = await save(conversationId, 2, ['R26'], ['R26'], 'target');
  const other = await save(randomUUID(), 3, ['R19'], ['R19']);
  const fields = { previousRunId: next.id };
  const result = await discuss('R19 依据是什么？', fields);
  assert.equal(result.usage.total, 123);
  assert.equal(result.run, undefined);
  assert.deepEqual(result.citations[0].steps, [1]);
  assert.equal(result.citations[0].runId, first.id);
  assert.equal(JSON.parse(prompts[0].manual).records[0].rule.id, 'R19');
  assert.equal(prompts[0].pageContext, undefined);
  assert.doesNotMatch(JSON.stringify(prompts[0]), /never-store-this|R25 提示/);
  assert.equal((await discuss('这个问题怎么修？', fields)).citations[0].ruleId, 'R19');
  assert.equal((await discuss('第1轮的 R25 为什么通过', fields)).citations[0].runId, first.id);
  await assert.rejects(discuss('R19', { ...fields, focusRunId: other.id }), /当前对话/);
  const missing = await discuss('R999什么意思', fields);
  assert.match(missing.reply, /找不到/);
  assert.equal(prompts.length, 3);
  const thread = await getConversation(conversationId, client);
  assert.equal(thread.count, 2);
  assert.equal(thread.chatCount, 4);
  assert.equal(thread.latestRunId, next.id);
  assert.equal(thread.messages.filter(item => item.discussion).length, 4);
  assert.equal((await workspace()).runs.length, 3);
  assert.doesNotMatch(JSON.stringify(await workspace()), /R999|never-store-this/);
  const turn = text => prepareTurn(ask(text, { ...fields, conversationId, url }), client);
  const focus = await turn('单独复测 R19');
  assert.deepEqual((await explorationContext(focus)).checklist.map(r => r.id), ['R19']);
  assert.deepEqual(focus.targetIds, ['R19']);
  await assert.rejects(explorationContext(await turn('复测 R999')), /找不到/);
  const resume = await turn('继续测试刚才没测完的地方');
  const previous = await explorationContext(resume);
  assert.deepEqual(previous.pending, ['R29']);
  assert.deepEqual(previous.covered, ['R19', 'R25', 'R26']);
  assert.deepEqual(previous.uncovered, ['R29 未完成']);
  assert.equal(resume.explorationLevel, 'deep');
  const otherModule = await turn('再探索一下仿真运行模块');
  otherModule.intent = 'deep';
  assert.deepEqual(await explorationContext(otherModule), { newGoal: true, firstRuleId: 'R30', checklist: [] });
  const draft = regressionDraft(first, 'R25');
  assert.equal(draft.modules[0].categories[0].cases.length, 1);
  assert.match(draft.modules[0].categories[0].cases[0].title, /R25/);
  await deleteRun(first.id);
  assert.doesNotMatch(JSON.stringify(await getConversation(conversationId, client)), new RegExp(first.id));
  const blank = randomUUID();
  await discuss('请总结附件', { conversationId: blank, files: [{ name: '需求.txt', kind: 'requirements',
    data: Buffer.from('不能为负数').toString('base64') }] });
  const saved = await getConversation(blank, client);
  assert.equal(saved.count, 0);
  assert.equal(saved.chatCount, 1);
  assert.equal(saved.files.length, 1);
  assert.equal((await getConversation(blank, randomUUID())).missing.length, 1);
  const testTurn = await prepareTurn(ask('执行测试', { conversationId: blank, url }), client);
  assert.equal(testTurn.sources[0].content, '不能为负数');
});

test('默认智能模式根据当前对话辨别指代和意图，无法确认时不操作页面', async t => {
  const requests = [], replies = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(JSON.parse(body).messages[1].content);
    requests.push(message);
    const content = JSON.stringify(replies.shift());
    res.end(JSON.stringify({ usage: { total_tokens: 50 }, choices: [{ message: { content } }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { ...ai, endpoint: 'http://127.0.0.1:' + server.address().port };
  const conversationId = randomUUID();
  const first = await save(conversationId, 1, ['R26', 'R29'], ['R26', 'R29']);
  const fields = { mode: 'auto', conversationId, previousRunId: first.id, url };
  const send = (text, ...answers) => {
    replies.push(...answers);
    return testConversation(ask(text, fields), config, undefined, () => assert.fail('意图未明确时不能恢复登录'));
  };
  const direct = await send('R26', { reply: 'R26 的现场证据来自第 1 步。' });
  assert.equal(direct.usage.calls, 1);
  assert.equal(direct.citations[0].ruleId, 'R26');
  const follow = await send('原来你指的是输入负数那一栏啊', { intent: 'chat', ruleId: 'R26', round: 1 },
    { reply: '对，这里指输入负数后的范围提示。' });
  assert.equal(follow.usage.total, 100);
  assert.equal(follow.citations[0].ruleId, 'R26');
  const context = JSON.parse(requests[1].manual);
  assert.equal(context.focus[0].ruleId, 'R26');
  assert.equal(context.rounds[0].level, 'deep');
  assert.equal(context.current, '原来你指的是输入负数那一栏啊');
  assert.equal(requests[1].pageContext, undefined);
  assert.deepEqual(requests[1].sources, []);
  assert.ok(!requests[1].manual.includes(first.id));
  const invalid = await send('刚才那个修好了', { intent: 'deep', request: '全面检查首页和报表联动' });
  assert.match(invalid.reply, /解释上次的结果/);
  const unknown = await send('改好了，再过一遍', { intent: 'target', request: '再过一遍', ruleId: 'R99', round: 1 });
  assert.match(unknown.reply, /哪一项/);
  const clarify = await send('那两项里挑一个', { intent: 'clarify', question: '你希望复测 R26 还是 R29？' });
  assert.match(clarify.reply, /R26 还是 R29/);
  const thread = await getConversation(conversationId);
  assert.equal(thread.count, 1);
  assert.equal(thread.chatCount, 5);
  assert.equal(thread.latestRunId, first.id);
  assert.equal(replies.length, 0);
});

async function simulate(decide, options = {}) {
  const id = randomUUID();
  await mkdir(join(storage, id, 'evidence'), { recursive: true });
  const run = { id, title: '模拟长任务', state: 'running', testMode: 'conversation', executionMode: 'exploration', baseURL: url,
    exploration: { steps: [], findings: [], uncovered: [], questions: [], browserErrors: [], checklist: options.checklist ?? [] } };
  let pageNo = 1;
  const page = { url: () => url, title: () => '报表', frames: () => [{}], on() {}, goto() {}, waitForTimeout() {},
    mouse: { wheel() { pageNo++; } }, locator: () => ({ evaluateAll: () => [], innerText: () => '第 ' + pageNo + ' 页' }),
    screenshot: () => { throw new Error('无截图模拟'); } };
  const input = { url, explorationLevel: 'deep', sources: [], messages: [{ role: 'user', content: '浏览报表' }], ...options };
  const contexts = [];
  await explore(run, async () => {}, new AbortController().signal, input, {}, undefined, {
    launch: () => ({ newContext: () => ({ route() {}, newPage: () => page }), close() {} }),
    ask(_sources, manual, _config, _page, _system, _schema, _cases, _validate, options) {
      contexts.push(JSON.parse(manual));
      return decide(contexts.length, options);
    }
  });
  assert.equal(run.state, 'complete', run.error);
  assert.ok(run.exploration.archiveReady, JSON.stringify(run.exploration.uncovered));
  return { run, ex: run.exploration, contexts };
}

const finish = { tool: 'finish', reason: '核对完成', summary: '已核对目标' };
const observe = { tool: 'observe', reason: '重看页面' };
test('复杂页面持续产生新证据，越过第 80 次决策后由模型结束', async () => {
  const { run, ex, contexts } = await simulate(n => n <= 82 ? { tool: 'scroll', reason: '查看下一页' } : finish);
  assert.equal(contexts.length, 83);
  assert.equal(ex.termination, 'finished');
  assert.equal(ex.maxDecisions, undefined);
  assert.ok(contexts.every(m => !('remainingTurns' in m) && !m.replan));
  assert.match(levelSummary(run), /已用 83 次决策/);
});

test('深度探索尊重主动结束，目标复测拦截无关规则并在取证后立即停止', async () => {
  const finding = { title: '范围核对', actual: '显示范围提示', kind: 'passed', evidence: [1], reproduction: ['查看提示'] };
  const action = { tool: 'record', reason: '核对提示', ruleId: 'R1', finding };
  const { ex } = await simulate(n => n === 1 ? action : finish, { checklist: [rule('R1')] });
  assert.equal(ex.termination, 'finished');
  assert.equal(ex.steps.length, 3);
  const target = await simulate(n => n === 1 ? { ...action, ruleId: 'R2' } : action,
    { intent: 'target', targetIds: ['R1'], checklist: [rule('R1')], explorationLevel: 'standard' });
  assert.match(target.ex.steps[1].error, /仅允许复测 R1/);
  assert.equal(target.ex.findings.length, 1);
  assert.equal(target.ex.termination, 'finished');
  assert.equal(target.contexts.length, 2);
  const stale = await simulate(n => n === 1 ? action : finish, {
    intent: 'target', targetIds: ['R1'], requiresAction: ['R1'], checklist: [rule('R1')], explorationLevel: 'standard'
  });
  assert.match(stale.ex.steps[1].error, /按原条件执行操作/);
  assert.equal(stale.ex.findings.length, 0);
  assert.match(stale.ex.summary, /未取得本轮复测结果/);
});

test('无进展 5 次调整策略，持续无效则停止，换方法取得新证据后可继续', async () => {
  const loop = await simulate(() => observe);
  assert.ok(loop.contexts[5].replan);
  assert.equal(loop.contexts.length, 10);
  assert.equal(loop.ex.termination, 'blocked');
  assert.ok(loop.ex.archiveReady);
  const changed = await simulate(n => n === 6 ? { tool: 'scroll', reason: '换一页' } : n === 12 ? finish : observe);
  assert.equal(changed.contexts[6].replan, undefined);
  assert.equal(changed.ex.termination, 'finished');
});

test('计入每次请求的输入和输出、标明估算，80% 提醒，预算耗尽保留已有观察', async () => {
  const meter = tokenMeter(1000);
  meter.record([], JSON.stringify({ usage: { prompt_tokens: 600, completion_tokens: 220 } }));
  assert.equal(meter.usage.total, 820);
  const budget = { durationMinutes: 60, usage: meter.usage };
  updateBudget(budget, 600000);
  assert.match(budget.budgetWarning, /时间剩余.*Token/);
  assert.throws(() => updateBudget(budget, 0), BudgetReached);
  assert.throws(() => meter.allowance(['表'.repeat(300)], 1000), BudgetReached);
  meter.record([], '{}');
  assert.equal(meter.usage.estimated, true);
  const { ex, contexts } = await simulate((n, options) => {
    options.meter.record([], JSON.stringify({ usage: { total_tokens: n === 1 ? 800 : 200 } }));
    return observe;
  }, { tokenLimit: 1000 });
  assert.equal(ex.termination, 'budget');
  assert.equal(contexts.length, 2);
  assert.match(contexts.at(-1).budgetWarning, /Token/);
  assert.equal(ex.steps.length, 2);
  assert.ok(ex.archiveReady);
});
