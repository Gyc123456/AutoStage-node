import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chromium } from '@playwright/test';
import { auditDraft, auditPlan, auditConversation, regressionDraft } from './audit.mjs';
import { planSchema } from './plan.mjs';
import { mapResults } from './runner/report-results.mjs';
import { observeNetwork, safeAddress } from './diagnostics.mjs';
import { controlRun, watchRun, withWorkerWatch, pauseLimit } from './live.mjs';
import { createPageWatch } from './run-page.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { capturePage } from './page-context.mjs';
import { reviewRequirements, supplementDraft } from './draft-review.mjs';
import { demoDraft } from './draft.mjs';

test('中文用例审查提示宽泛预期、重复、风险和缺失项', () => {
  const item = { module: '订单', title: '删除', precondition: '已有测试订单', steps: [{ action: '删除订单', expected: '操作成功' }] };
  const review = auditDraft([item, item, { ...item, steps: [{ action: '查看', expected: '' }] }]);
  assert.equal(review.mapped, 0);
  for (const text of ['重复', '表述宽泛', '变更数据', '缺少明确预期']) assert.ok(review.issues.some(issue => issue.message.includes(text)));
});

test('AI 查漏只保留带原文且未重名的建议，手动采纳后产生独立新草稿', async () => {
  const candidate = { title: '面积下限', precondition: '打开试算页', steps: [{ action: '输入 0', expected: '显示错误' }] };
  const item = { quote: '输入 0 显示错误', reason: '缺少下限', candidate };
  const answer = await reviewRequirements({ name: 'a.txt', content: '规则为输入 0 显示错误' }, [candidate], 1, { mode: 'live' },
    async () => ({ suggestions: [item, { ...item, quote: '资料里不存在的引用' },
      { ...item, candidate: { ...candidate, title: '补充下限' } }] }));
  assert.equal(answer.omitted, 2);
  const next = supplementDraft(demoDraft, answer.suggestions);
  assert.equal(next.modules.length, demoDraft.modules.length + 1);
  assert.match(next.modules.at(-1).categories[0].cases[0].comment, /输入 0 显示错误/);
});

test('错误码与控件状态不能只靠编号匹配', () => {
  const cases = [
    { expectedResults: ['按钮不可用'], steps: [{ action: 'enabled', expected: true, expectation: 1 }] },
    { expectedResults: ['字段只读'], steps: [{ action: 'editable', expected: false, expectation: 1 }] },
    { expectedResults: ['HTTP 422，错误码 AREA_RANGE'], steps: [{ action: 'request', status: 422, check: { equals: 'OTHER' }, expectation: 1 }] }
  ];
  assert.equal(auditPlan({ cases }).mapped, 1);
});

test('页面采集失败保留服务端 503 诊断，省略查询参数与响应内容', async t => {
  const server = createServer((_, res) => res.writeHead(503).end('private-value'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await assert.rejects(capturePage('http://127.0.0.1:' + server.address().port + '/check?token=private-value'), error => {
    assert.ok(error.diagnostics.events.some(e => e.kind === 'server' && e.status === 503));
    assert.ok(!JSON.stringify(error.diagnostics).includes('private-value'));
    return true;
  });
});

test('不能用可见、HTTP 成功、错误的金额或同一断言代替多项预期', () => {
  const base = { module: '试算', category: '金额', title: '金额展示', expectedResults: ['显示金额 24.00'] };
  const amount = { action: 'text', selector: '#amount', expected: '24.00', expectation: 1 };
  const plan = planSchema.parse({ title: '核对', cases: [
    { ...base, steps: [amount] },
    { ...base, steps: [{ action: 'visible', selector: '#amount', expectation: 1 }] },
    { ...base, steps: [{ action: 'request', path: '/amount', method: 'GET', status: 200, expectation: 1 }] },
    { ...base, steps: [{ ...amount, expected: '124.00' }] },
    { ...base, expectedResults: [...base.expectedResults, '手续费 2.00'], steps: [amount] }
  ] });
  const review = auditPlan(plan);
  assert.deepEqual([review.mapped, review.total], [2, 6]);
  const report = { suites: [{ specs: plan.cases.map((_, i) => ({
    title: '[' + (i + 1) + '] 金额展示', tests: [{ results: [{ status: 'passed' }] }]
  })) }] };
  assert.deepEqual(mapResults(report, plan).map(r => r.status), ['passed', 'pending', 'pending', 'pending', 'pending']);
});

test('对话审查区分历史证据和本轮证据，生成回归用例沿用预期，不用实际值反推', () => {
  const rule = { id: 'R1', title: '购票', condition: '座位为空', expected: '不可提交', basis: { reference: '验收条件' }, status: 'suspected' };
  const run = { id: 'current', title: '预订', testMode: 'conversation', state: 'complete', exploration: {
    checklist: [{ ...rule, evidence: { runId: 'previous', steps: [1] } }, { ...rule, id: 'R2', evidence: { runId: 'current', steps: [1] } }],
    steps: [{ id: 1, snapshot: {} }], findings: [
      { ...rule, basis: '验收条件', kind: 'suspected', evidence: [1], actual: '可以提交', reproduction: ['进入选座', '检查提交按钮'] },
      { kind: 'observation', evidence: [1], actual: '可以提交' }
    ]
  } };
  const review = auditConversation(run, ['R2']);
  assert.equal(review.mapped, 1);
  assert.match(review.issues[0].message, /历史证据/);
  assert.match(review.issues[1].message, /复测/);
  const cases = regressionDraft(run).modules[0].categories[0].cases;
  assert.equal(cases.length, 1);
  assert.equal(cases[0].steps.at(-1).expected, '不可提交');
  assert.ok(!JSON.stringify(cases).includes('可以提交'));
});

test('诊断合并同一步请求，区分主动拦截、超时和预期的 422，剔除敏感内容并限制容量', () => {
  const page = new EventEmitter();
  const network = observeNetwork(page, 2);
  const url = 'https://hidden:hidden@local.test/api/token/hidden?key=hidden#hidden';
  assert.equal(safeAddress(url), 'https://local.test/api/token/…');
  const req = { method: () => 'POST', url: () => url, failure: () => ({ errorText: 'net::ERR_TIMED_OUT hidden' }) };
  page.url = () => url;
  page.emit('request', req);
  network.step(2);
  page.emit('requestfailed', req);
  network.block(req);
  page.emit('requestfailed', req);
  page.emit('console', { type: () => 'error', text: () => 'hidden' });
  network.api('GET', url, 422, 422, Date.now());
  for (let i = 0; i < 2; i++) network.api('GET', url, 401, 200, Date.now());
  assert.equal(network.data.issues, 5);
  assert.equal(network.data.requests, 5);
  assert.equal(network.data.events[0].step, 1);
  assert.deepEqual(network.data.events.map(e => e.kind), ['timeout', 'policy', 'console', undefined, 'auth']);
  assert.equal(network.data.events.at(-1).count, 2);
  for (let i = 0; i < 70; i++) network.api('GET', 'https://local.test/' + i, 200, 200, Date.now());
  assert.equal(network.data.events.length, 60);
  assert.equal(network.data.events[0].kind, 'timeout');
  assert.ok(!JSON.stringify(network.data).includes('hidden'));
  network.close();
  assert.equal(page.listenerCount('request'), 0);
});

test('实时查看仅允许发起方操作，单步后暂停，登录中不能继续，超时停止', async t => {
  const session = watchRun('test', 'owner');
  t.after(() => session.close());
  const command = action => controlRun('test', 'owner', action);
  assert.equal(controlRun('test', 'stranger', 'resume'), null);
  assert.equal(session.update({ type: 'arrive', sensitive: true }).wait, true);
  command('resume');
  assert.equal(session.update({ type: 'wait', sensitive: true }).wait, true);
  command('step');
  assert.equal(session.update({ type: 'wait', sensitive: false }).wait, false);
  assert.equal(session.update({ type: 'arrive' }).wait, true);
  command('resume');
  session.update({ type: 'wait' });
  assert.equal(command('pause').phase, 'pausing');
  assert.equal(session.update({ type: 'arrive' }).wait, true);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + pauseLimit + 1);
  assert.equal(session.update({ type: 'wait' }).expired, true);
});

test('独立窗口登录页隐藏画面，接管后恢复浏览，关闭后清理连接', async t => {
  const session = watchRun('browser', 'local');
  const browser = await chromium.launch();
  t.after(async () => { session.close(); await browser.close(); });
  const page = await browser.newPage();
  await page.route('http://fixture.test/**', route => route.fulfill({ contentType: 'text/html', body: '<input type="password">' }));
  await page.goto('http://fixture.test');
  const env = {};
  await withWorkerWatch(session, env, async () => {
    const response = await fetch('http://127.0.0.1:' + env.AUTOSTAGE_WATCH_PORT, { method: 'POST', body: '{}' });
    assert.equal(response.status, 403);
    const monitor = createPageWatch(page, page.url(), event => session.update(event));
    const paused = monitor.checkpoint('验证');
    const status = () => controlRun('browser', 'local', 'status');
    await delay(1100);
    assert.equal(status().sensitive, true);
    assert.equal(status().frame, undefined);
    await page.setContent('<h1>Test</h1>');
    for (let i = 0; i < 25 && !status().frame; i++) await delay(150);
    assert.match(status().frame, /^\/9j/);
    controlRun('browser', 'local', 'resume');
    assert.ok(await paused > 0);
    await monitor.close();
    assert.equal(status().frame, undefined);
  });
});
