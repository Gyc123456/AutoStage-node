import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';

const folder = await mkdtemp(join(tmpdir(), 'autostage-threads-'));
const prior = process.env.AUTOSTAGE_STORAGE;
process.env.AUTOSTAGE_STORAGE = folder;
const { workspace, getConversation, changeConversation, prepareTurn, contextMessages, deleteRun, saveDiscussion } = await import('./conversation-store.mjs');
const { getRun, reviewRun, startExplorationRecord, isRunActive } = await import('./runner/jobs.mjs');
const { explorationContext } = await import('./conversation-replies.mjs');
const { applyChecklistDecision } = await import('./exploration-checklist.mjs');
const { conversationInput } = await import('./conversation.mjs');
if (prior === undefined) delete process.env.AUTOSTAGE_STORAGE;
else process.env.AUTOSTAGE_STORAGE = prior;
after(async () => {
  assert.equal(dirname(resolve(folder)), resolve(tmpdir()));
  assert.ok(basename(folder).startsWith('autostage-threads-'));
  await rm(folder, { recursive: true, force: true });
});

const url = 'http://example.test/';
let timestamp = Date.now();
async function save(conversation, state = 'complete', exploration = {}) {
  const id = randomUUID();
  await mkdir(join(folder, id));
  await writeFile(join(folder, id, 'run.json'), JSON.stringify({
    id, testMode: 'conversation', executionMode: 'exploration', state, createdAt: new Date(timestamp += 1000).toISOString(),
    title: '测试', baseURL: url, conversation: { targetURL: url, ...conversation },
    exploration: { summary: '结果 ' + conversation.scope, findings: [], steps: [], questions: [], ...exploration }
  }));
  return id;
}
const request = (conversationId, previousRunId, content, files = []) => conversationInput({
  conversationId, previousRunId, messages: [{ role: 'user', content }], url, files,
  ai: { mode: 'live', key: 'must-not-persist' }
});

test('人工通过只影响所点记录，保留原始证据，只有清单当前记录影响续测，可撤销', async () => {
  const thread = randomUUID();
  const finding = (recordedAt, evidence, kind = 'suspected') => ({
    ruleId: 'R1', title: '输入校验', actual: '未提示', kind, evidence: [evidence], recordedAt
  });
  const id = await save({ id: thread, scope: '核对报表' }, 'complete', {
    level: 'deep', summary: '疑似缺陷：R1 未提示', evidenceLevel: 'standard',
    findings: [finding(2, 1), finding(4, 3), finding(5, 3, 'observation')],
    steps: [{ id: 1, snapshot: { title: '报表' } }, { id: 3, snapshot: { title: '报表' } }],
    uncovered: ['清单中仍待复测的疑点 · R1', '未覆盖其他日期']
  });
  const file = join(folder, id, 'run.json');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  raw.exploration.findings[2].ruleId = 'R2';
  raw.exploration.checklist = [{ id: 'R1', status: 'suspected', recordedAt: 4, evidence: { runId: id, steps: [3] },
    title: '输入校验', condition: '输入零', expected: '出现提示', basis: { type: 'requirement', reference: '手册' } }];
  await writeFile(file, JSON.stringify(raw));
  const review = (findingIndex, status = 'passed', revision = 0, reason = '此场景允许零') =>
    reviewRun(id, undefined, { findingIndex, status, revision, reason });
  await assert.rejects(review(2), /仅可复核/);
  await assert.rejects(review(8), /仅可复核/);
  await assert.rejects(review(0, 'failed'), /判定无效/);
  await assert.rejects(review(0, 'restore'), /状态已变化/);
  await assert.rejects(review(0, 'passed', 0, '长'.repeat(2001)), /判定无效/);
  const attempts = await Promise.allSettled([review(0), review(0)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const partial = (await getRun(id)).exploration;
  assert.deepEqual(partial.findings.map(item => item.kind), ['passed', 'suspected', 'observation']);
  assert.equal(partial.checklist[0].status, 'suspected');
  assert.equal(partial.summarySections.find(s => s.kind === 'suspected').items[0].review.findingIndex, 1);
  const accepted = (await review(1)).exploration;
  assert.equal(accepted.checklist[0].manualReview.reason, '此场景允许零');
  assert.deepEqual(accepted.uncovered, ['未覆盖其他日期']);
  assert.equal(accepted.evidenceLevel, 'standard');
  const message = (await getConversation(thread)).messages.at(-1);
  assert.deepEqual(message.output.counts, { passed: 2, suspected: 0, observation: 1 });
  assert.match(message.content, /人工通过/);
  const resume = () => prepareTurn(request(thread, id, '继续测试')).then(explorationContext);
  assert.deepEqual((await resume()).covered, ['R1']);
  const retest = applyChecklistDecision(accepted.checklist,
    { tool: 'record', ruleId: 'R1', finding: finding(2, 1) }, 'another', raw.exploration.steps);
  assert.equal(retest.checklist[0].manualReview, undefined);
  assert.equal(retest.checklist[0].status, 'suspected');
  const restored = (await review(1, 'restore', 1, '')).exploration;
  assert.equal(restored.findings[1].reviewHistory.length, 2);
  assert.equal(restored.findings[1].manualReview, undefined);
  assert.equal(restored.checklist[0].status, 'suspected');
  assert.deepEqual((await resume()).pending, ['R1']);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), raw);
  await deleteRun(id);
  await assert.rejects(readFile(join(folder, id, 'manual-reviews.json')), { code: 'ENOENT' });
});

test('历史结果单独给出报告统计，保留原始回复和补测上下文', async () => {
  const summary = '全部通过。通过项：R2 填写成功。';
  const questions = ['是否允许负数？', '单位是什么？'];
  const id = await save({ scope: '核对数据', reply: '开始测试' }, 'complete', {
    summary, questions, level: 'standard',
    findings: [{ kind: 'suspected', actual: '报告中的详细信息' }, { kind: 'passed' }, { kind: 'observation' }]
  });
  const { messages } = await getConversation(id);
  const { content, output } = messages.at(-1);
  assert.equal(messages[0].output, undefined);
  assert.equal(messages[1].output, undefined);
  assert.deepEqual(output.counts, { suspected: 1, passed: 1, observation: 1 });
  assert.equal(output.summary, summary);
  assert.deepEqual(output.questions, questions);
  assert.match(output.evidence, /本轮证据等级/);
  assert.equal(content, ['本轮探索已结束。', summary, output.evidence, '请补充以下信息', ...questions].join('\n'));
  assert.doesNotMatch(JSON.stringify(messages), /报告中的详细信息/);
  const next = await prepareTurn(request(id, id, '继续'));
  assert.deepEqual(next.messages.at(-2), { role: 'assistant', content });
  const stale = await save({ scope: '未正常结束' }, 'running');
  const interrupted = (await getConversation(stale)).messages.at(-1);
  assert.equal(interrupted.output.interrupted, true);
  assert.match(interrupted.content, /本轮探索中断/);
  assert.match(interrupted.output.error, /已中断/);
});

test('旧记录按补测关系还原，重命名和归档不修改原报告，同网址的其他模块互不影响', async () => {
  const a = await save({ scope: 'A 模块初测' });
  const b = await save({ scope: 'B 模块初测' });
  const next = await save({ scope: '复测 A', previousRunId: a });
  const snapshot = await readFile(join(folder, a, 'run.json'), 'utf8');
  const details = await getConversation(a);
  assert.equal(details.legacy, true);
  assert.equal(details.latestRunId, next);
  assert.deepEqual(details.messages.filter(m => m.runId).map(m => m.runId), [a, next]);
  assert.doesNotMatch(JSON.stringify(details), /B 模块/);
  await changeConversation(a, { name: '模块 A', archived: true });
  const { runs, conversations } = await workspace();
  assert.deepEqual(runs.filter(r => r.conversationName === '模块 A').map(r => r.id), [next, a]);
  assert.equal(conversations.find(item => item.id === b).archived, false);
  await assert.rejects(prepareTurn(request(a, next, '补测')), /已归档/);
  await changeConversation(a, { archived: false });
  await assert.rejects(prepareTurn(request(a, b, '补测')), /不一致/);
  await assert.rejects(prepareTurn(request(a, a, '过期请求')), /已更新/);
  await assert.rejects(prepareTurn({ ...request(a, next, '补测'), url: url + 'other' }), /不一致/);
  const current = await prepareTurn(request(a, next, '再次复测'));
  assert.equal(current.messages.at(-1).content, '再次复测');
  assert.equal(current.messages[0].content, 'A 模块初测');
  assert.equal(await readFile(join(folder, a, 'run.json'), 'utf8'), snapshot);
});

test('未运行的对话可以命名，发送的附件可跨轮恢复，不暴露解析正文或配置', async () => {
  const id = randomUUID(), client = randomUUID();
  await changeConversation(id, { name: '排期' });
  assert.equal((await getConversation(id, client)).count, 0);
  const file = { name: '规则.txt', kind: 'requirements', data: Buffer.from('A 专用依据').toString('base64') };
  const input = await prepareTurn(request(id, undefined, '初测', [file]), client);
  const first = await save({ id, scope: '初测', reply: '已启动', attachments: input.attachments });
  const restored = await getConversation(id, client);
  assert.equal(restored.files[0].name, file.name);
  assert.equal(restored.messages[0].files.length, 1);
  assert.equal(restored.messages[1].content, '已启动');
  assert.doesNotMatch(JSON.stringify(restored), /A 专用依据|must-not-persist/);
  assert.deepEqual((await getConversation(id, randomUUID())).missing, [file.name]);
  const turn = await prepareTurn(request(id, first, '再次检查'), client);
  assert.equal(turn.sources[0].content, 'A 专用依据');
  assert.equal(turn.reusedFiles, 1);
  assert.equal(turn.messages.some(m => m.content === '已启动'), false);
  const second = await save({ id, scope: '再次检查', attachments: turn.attachments, previousRunId: first });
  const details = await getConversation(id, client);
  assert.equal(details.latestRunId, second);
  assert.equal(details.messages.filter(m => m.files?.length).length, 1);
  const third = await save({ id, scope: '换浏览器继续', attachments: [], previousRunId: second });
  assert.equal((await prepareTurn(request(id, third, '回到原浏览器'), client)).sources[0].content, 'A 专用依据');
  assert.deepEqual((await prepareTurn(request(randomUUID(), undefined, '其他模块'), client)).sources, []);
  await assert.rejects(changeConversation('../bad', { name: '无效' }));
  await assert.rejects(changeConversation(id, { name: '  ' }));
});

test('只删除选中的历史报告和附件，重复删除或非法编号不会影响其他记录', async () => {
  const id = randomUUID(), other = await save({ scope: '保留' });
  const target = join(folder, id);
  await mkdir(join(target, 'evidence'), { recursive: true });
  await writeFile(join(target, 'run.json'), JSON.stringify({ id, testMode: 'agent', state: 'complete' }));
  await writeFile(join(target, 'manual-reviews.json'), '{}');
  await writeFile(join(target, 'report.zip'), 'archive');
  await writeFile(join(target, 'evidence', 'case-1-1.png'), 'image');
  await assert.rejects(deleteRun('../' + other), /编号无效/);
  await assert.rejects(deleteRun('conversations'), /编号无效/);
  await assert.rejects(deleteRun([id]), /编号无效/);
  assert.deepEqual(await deleteRun(id), { id });
  await assert.rejects(deleteRun(id), { code: 'ENOENT' });
  await assert.rejects(readFile(join(target, 'evidence', 'case-1-1.png')), { code: 'ENOENT' });
  assert.equal((await getRun(other)).id, other);
});

test('删除中间轮和首轮后，新旧对话仍可继续补测，保留其他轮的原始报告', async () => {
  for (const legacy of [true, false]) {
    const options = legacy ? {} : { id: randomUUID() };
    const first = await save({ ...options, scope: '第一轮' });
    const id = options.id ?? first;
    const second = await save({ ...options, scope: '第二轮', previousRunId: first }, 'error');
    const last = await save({ ...options, scope: '第三轮', previousRunId: second });
    const snapshot = await readFile(join(folder, last, 'run.json'), 'utf8');
    await changeConversation(id, { name: '连续补测' });
    await deleteRun(second);
    assert.deepEqual((await getConversation(id)).messages.filter(m => m.runId).map(m => m.runId), [first, last]);
    await deleteRun(first);
    const thread = await getConversation(id);
    assert.equal(thread.name, '连续补测');
    assert.equal(thread.count, 1);
    assert.equal(thread.latestRunId, last);
    assert.equal(await readFile(join(folder, last, 'run.json'), 'utf8'), snapshot);
    const turn = await prepareTurn(request(id, last, '继续'));
    assert.equal(turn.messages[0].content, '第三轮');
    await deleteRun(last);
    assert.equal((await getConversation(id)).count, 0);
  }
});

test('旧工作区只剩归档或恢复标记时，不再生成未命名对话', async () => {
  const dir = join(folder, 'conversations');
  await mkdir(dir, { recursive: true });
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const [i, id] of ids.entries()) {
    await writeFile(join(dir, id + '.json'), JSON.stringify({ archived: i !== 2, createdAt: new Date().toISOString() }));
  }
  const { conversations } = await workspace();
  assert.ok(!conversations.some(row => ids.includes(row.id)));
  for (const id of ids) await assert.rejects(getConversation(id), /找不到该对话/);
});

test('删除已归档对话的最后一轮才清理归档，其他归档、其他轮次和未发送的命名对话保留', async () => {
  const draft = randomUUID();
  await changeConversation(draft, { name: '待测模块' });
  const modern = randomUUID();
  const first = await save({ id: modern, scope: '第一轮' });
  const second = await save({ id: modern, scope: '第二轮', previousRunId: first });
  const legacy = await save({ scope: '旧版第一轮' });
  const last = await save({ scope: '旧版第二轮', previousRunId: legacy });
  await changeConversation(modern, { archived: true });
  await changeConversation(legacy, { archived: true, name: '归档的旧版对话' });
  await deleteRun(first);
  await deleteRun(legacy);
  for (const [id, remaining] of [[modern, second], [legacy, last]]) {
    const thread = await getConversation(id);
    assert.equal(thread.archived, true);
    assert.equal(thread.count, 1);
    assert.equal(thread.latestRunId, remaining);
    await deleteRun(remaining);
    await assert.rejects(getConversation(id), /找不到该对话/);
    await assert.rejects(readFile(join(folder, 'conversations', id + '.json')), { code: 'ENOENT' });
    assert.equal((await workspace()).conversations.some(item => item.id === id), false);
  }
  assert.equal((await getConversation(draft)).name, '待测模块');
  assert.equal((await prepareTurn(request(modern, undefined, '新的测试'))).rounds.length, 0);
});

test('删除归档中的最后一轮时保留独立问答，仅移除已删除报告的引用', async () => {
  const id = randomUUID();
  const run = await save({ id, scope: '检查首页' });
  await saveDiscussion(request(id, run, '解释一下 R1'), {
    reply: '原报告有一条观察。', citations: [{ runId: run, ruleId: 'R1' }]
  });
  await changeConversation(id, { archived: true });
  await deleteRun(run);
  const thread = await getConversation(id);
  assert.equal(thread.archived, true);
  assert.equal(thread.count, 0);
  assert.equal(thread.chatCount, 1);
  assert.deepEqual(thread.messages.map(item => item.content), ['解释一下 R1', '原报告有一条观察。']);
  assert.deepEqual(thread.messages.at(-1).citations, []);
  await changeConversation(id, { archived: false });
  assert.equal((await getConversation(id)).archived, false);
});

test('运行中的测试不可删除，结束后可以删除', async () => {
  const done = Promise.withResolvers();
  const { id } = await startExplorationRecord({ title: '执行中' }, () => done.promise);
  try {
    await assert.rejects(deleteRun(id), { code: 'RUN_ACTIVE' });
    await assert.rejects(deleteRun(id.toUpperCase()), { code: 'RUN_ACTIVE' });
    assert.equal((await getRun(id)).state, 'running');
  } finally {
    done.resolve();
  }
  for (let i = 0; i < 100 && isRunActive(id); i++) await new Promise(resolve => setTimeout(resolve, 20));
  await deleteRun(id);
  await assert.rejects(getRun(id), { code: 'ENOENT' });
});

test('长对话只压缩发给模型的内容，保留初始目标、最近消息和完整原记录', () => {
  const previous = Array.from({ length: 80 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', content: '第' + index + '条 ' + '测'.repeat(1900)
  }));
  const messages = contextMessages(previous, '修改后只复测关键规则');
  assert.ok(messages.length <= 40);
  assert.ok(messages.reduce((n, msg) => n + msg.content.length, 0) <= 48000);
  assert.match(messages[0].content, /首次目标 · 第0条/);
  assert.deepEqual(messages.at(-2), previous.at(-1));
  assert.equal(messages.at(-1).content, '修改后只复测关键规则');
  assert.equal(previous.length, 80);
});
