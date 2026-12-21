import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// jobs.mjs selects its storage directory when imported.
const storage = await mkdtemp(join(tmpdir(), 'autostage-exploration-test-'));
const previousStorage = process.env.AUTOSTAGE_STORAGE;
process.env.AUTOSTAGE_STORAGE = storage;
const { explore } = await import('./exploration.mjs');
const { getRun, runPath, startExplorationRecord, stopExploration } = await import('./runner/jobs.mjs');
if (previousStorage === undefined) delete process.env.AUTOSTAGE_STORAGE;
else process.env.AUTOSTAGE_STORAGE = previousStorage;
after(() => rm(storage, { recursive: true, force: true }));

const url = 'http://fixture.test/';
const input = { url, messages: [{ role: 'user', content: '观察页面并滚动' }], sources: [] };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=', 'base64');

async function waitForResult(check, message) {
  const deadline = Date.now() + 5000;
  do {
    const result = await check();
    if (result) return result;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(message);
}

function waitForEnd(id) {
  return waitForResult(async () => {
    const run = await getRun(id);
    return run.state !== 'running' && run;
  }, '探索任务未按时结束');
}

for (const scenario of [
  { name: '第 7 步滚动无响应时超时结束并释放执行锁', hangAt: 'wheel' },
  { name: '第 7 步滚动后的页面观察无响应时保留先前证据', hangAt: 'observe' },
  { name: '用户可以停止卡在第 7 步滚动的任务', hangAt: 'wheel', stop: true }
]) {
  test(scenario.name, async () => {
    const never = new Promise(() => {});
    let hanging = false;
    let decisions = 0, wheels = 0, observations = 0, closes = 0;
    function hang() { hanging = true; return never; }
    const page = {
      url: () => url, title: () => '模拟页面', frames: () => [{}], on() {}, goto() {}, waitForTimeout() {},
      mouse: { wheel() { wheels++; if (scenario.hangAt === 'wheel') return hang(); } },
      locator: () => ({
        evaluateAll() {
          observations++;
          if (wheels && scenario.hangAt === 'observe') return hang();
          return [];
        },
        innerText: () => '观察 ' + observations
      }),
      screenshot: ({ path }) => writeFile(path, png)
    };
    const browser = {
      newContext: () => ({ route() {}, newPage: () => page }),
      close() { closes++; return never; }
    };
    const dependencies = {
      launch: () => browser,
      ask() {
        decisions++;
        if (decisions === 1) return { tool: 'observe', reason: '识别可滚动区域', ruleUpdates: [
          { id: 'R1', title: '滚动后可读下一行', condition: '内容超过一屏' }
        ] };
        if (decisions < 6) return { tool: 'observe', reason: '观察页面' };
        if (decisions === 6) return { tool: 'scroll', reason: '向下滚动', value: 'down' };
        return { tool: 'finish', reason: '结束', summary: '不应到达此处' };
      },
      browserTimeoutMs: scenario.stop ? 60_000 : 250,
      closeTimeoutMs: 50
    };
    const metadata = { baseURL: url, exploration: { steps: [], findings: [], questions: [], uncovered: [], browserErrors: [] } };
    const { id } = await startExplorationRecord(metadata,
      (run, save, signal) => explore(run, save, signal, input, {}, undefined, dependencies));
    if (scenario.stop) {
      await waitForResult(() => hanging, '未进入第 7 步滚动');
      assert.equal(stopExploration(id).stopping, true);
    }
    const run = await waitForEnd(id);
    assert.equal(run.state, scenario.stop ? 'complete' : 'error');
    assert.equal(run.exploration.termination, scenario.stop ? 'stopped' : 'error');
    assert.equal(run.exploration.checklist[0].status, 'pending');
    assert.ok(run.exploration.uncovered.some(item => item.includes('R1')));
    if (!scenario.stop) assert.match(run.error, /第\s*7\s*步/);
    assert.equal(decisions, 6);
    assert.equal(wheels, 1);
    assert.ok(closes > 0);
    const steps = run.exploration.steps;
    assert.deepEqual(steps.map(step => step.id), [1, 2, 3, 4, 5, 6, 7]);
    for (const step of steps.slice(0, 6)) {
      assert.equal(step.snapshot.text, '观察 ' + step.id);
      assert.deepEqual(await readFile(runPath(id, 'evidence/' + step.screenshot)), png);
    }
    assert.equal(steps[6].tool, 'scroll');
    assert.equal(steps[6].snapshot, undefined);
    assert.equal(steps[6].screenshot, undefined);
    assert.equal(run.exploration.archiveReady, true);

    // A terminal record can be visible just before the runner releases its lock.
    const next = await waitForResult(async () => {
      try { return await startExplorationRecord({}, async () => {}); }
      catch (error) { if (/当前有测试运行中/.test(error.message)) return false; throw error; }
    }, '结束后仍无法启动下一次任务');
    assert.equal((await waitForEnd(next.id)).state, 'complete');
  });
}
