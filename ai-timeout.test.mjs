import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { aiRequestTimeoutMs, requestAI } from './ai.mjs';
import { requestExplorationDecision } from './exploration-decision.mjs';

test('AI 请求最长 30 分钟，探索剩余时间更短时遵守本轮截止时间', async () => {
  assert.equal(aiRequestTimeoutMs, 1_800_000);
  for (const [deadline, expected] of [[3600000, 1800000], [15000, 15000]]) {
    const limit = await requestExplorationDecision({ instruction: '测试' }, {
      signal: new AbortController().signal, now: () => 0, deadline,
      ask: async (...args) => args.at(-1).timeoutMs
    });
    assert.equal(limit, expected);
  }
});

test('等待模型时仍可手动停止，短截止时间不会被 30 分钟覆盖', async t => {
  const controller = new AbortController();
  const reason = new Error('停止本轮');
  const server = createServer((req, res) => {
    if (req.url === '/stop') controller.abort(reason);
    else res.writeHead(200, { 'Content-Type': 'application/json' }).write('{');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (path, options) => requestAI([], '', {
    mode: 'live', model: 'test', key: 'local-fixture', endpoint: 'http://127.0.0.1:' + server.address().port + path
  }, undefined, '测试', {}, 1, undefined, options);
  await assert.rejects(request('/stop', { signal: controller.signal }), e => e === reason);
  await assert.rejects(request('/slow', { timeoutMs: 250 }), /AI 请求超时（上限 0.25 秒/);
});
