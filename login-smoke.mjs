// This synthetic site grants test-only state with a button. No account or captcha is used.
import { chromium } from '@playwright/test';
import { browserOptions } from './browser-options.mjs';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { openLogin, confirmLogin, loginStatus, discardLogin, loginFor } from './browser-login.mjs';
import { capturePage } from './page-context.mjs';

const canary = 'autostage-secret-fixture-';
function requireSession(req, body) {
  if (!req.headers.cookie?.includes('authenticated=' + canary + 'cookie')) return '<!doctype html><title>登录</title>' +
    '<input type="password"><button>进入测试页</button><script>' +
    'document.querySelector("button").onclick = async () => {' +
    'const db = indexedDB.open("example"); db.onupgradeneeded = () => db.result.createObjectStore("account");' +
    'db.onsuccess = () => { const tx = db.result.transaction("account","readwrite");' +
    'tx.objectStore("account").put("' + canary + 'idb","id"); tx.oncomplete = () => {' +
    'document.cookie = "authenticated=' + canary + 'cookie; Path=/; SameSite=Strict";' +
    'localStorage.setItem("user","' + canary + 'local"); sessionStorage.setItem("user","' + canary + 'session");' +
    'location.replace("/demo?workspace=1#/work"); }; }; };</script>';
  return body + '<script>' +
    'const db = indexedDB.open("example"); db.onsuccess = () => {' +
    'const lock = () => document.body.innerHTML = "<input type=password>";' +
    'if (!db.result.objectStoreNames.contains("account")) return lock();' +
    'const get = db.result.transaction("account").objectStore("account").get("id");' +
    'get.onsuccess = () => { if (!get.result || !localStorage.user || !sessionStorage.user) lock(); }; };</script>';
}

async function fixtureLogin(origin, headed = false) {
  let browser;
  const { key } = await openLogin(origin + '/demo', async () => (browser = await chromium.launch(browserOptions(!headed))));
  try {
    const page = browser.contexts()[0].pages()[0];
    await page.getByRole('button').waitFor();
    await assert.rejects(confirmLogin(key, true), /完成验证/);
    assert.equal(loginStatus(key).status, 'pending');
    assert.throws(() => loginFor(key, origin + '/demo'), /完成登录/);
    await page.getByRole('button').click();
    await page.waitForURL('**/demo?workspace=1#/work');
    await page.locator('#go').waitFor();
    const ready = await confirmLogin(key, true);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.url, origin + '/demo?workspace=1#/work');
    assert.equal(browser.isConnected(), false);
    assert.ok(!JSON.stringify(ready).includes(canary));
    assert.throws(() => loginFor(key, origin.replace('127.0.0.1', 'localhost')), /不同源/);
    return key;
  } catch (error) {
    await discardLogin(key);
    throw error;
  }
}

async function exerciseTests(origin, ai, key) {
  const { startRun, getRun } = await import('./runner/jobs.mjs');
  const { testConversation, conversationInput } = await import('./conversation.mjs');
  const url = origin + '/demo?workspace=1#/work';
  const login = loginFor(key, url);
  const wait = async id => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const run = await getRun(id);
      if (run.state !== 'running') {
        assert.equal(run.state, 'complete', run.error);
        return run;
      }
      await delay(120);
    }
    assert.fail('测试运行超时');
  };
  await assert.rejects(capturePage(url), /独立登录/);
  const captured = await capturePage(url, login);
  assert.equal(captured.pageContext.title, '试算');
  assert.equal(captured.pageContext.dom, '');
  assert.ok(captured.pageContext.controls.some(item => item.name === '面积'));
  const plan = { title: '登录后的文档测试', cases: [{ title: '检查登录后的控件',
    steps: [{ action: 'goto', path: '/demo?workspace=1#/work' }, { action: 'text', selector: '#go', expected: '计算' }] }] };
  const job = await startRun(plan, url, {}, undefined, { login });
  assert.equal((await wait(job.id)).counts.passed, 1);
  const input = conversationInput({ ai, url, mode: 'target', messages: [{ role: 'user', content: '检查登录后页面' }] });
  const result = await testConversation(input, ai, undefined, login);
  const report = await wait(result.run.id);
  assert.equal(report.exploration.steps[0].snapshot.title, '试算');
  assert.equal(report.exploration.termination, 'finished');
}

async function verifyIsolation(key, requests, folder) {
  await discardLogin(key);
  assert.throws(() => loginFor(key, 'http://localhost/'), /过期/);
  const privateValues = [canary, key];
  for (const part of privateValues) assert.ok(!requests.join('').includes(part), '会话数据进入模型请求');
  const files = await readdir(folder, { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (!file.isFile() || !/\.(?:txt|json|html|mjs|ts|md|log)$/.test(file.name)) continue;
    const content = await readFile(join(file.parentPath, file.name), 'utf8');
    for (const part of privateValues) assert.ok(!content.includes(part), '会话数据写入文件 ' + file.name);
  }
}

test('文档与对话可以复用独立登录，登录数据不进入模型请求或报告', { timeout: 120000 }, async t => {
  const previous = process.env.AUTOSTAGE_STORAGE;
  const folder = await mkdtemp(join(tmpdir(), 'autostage-login-'));
  process.env.AUTOSTAGE_STORAGE = folder;
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url.split('?')[0] === '/demo') {
      const page = '<!doctype html><title>试算</title><label>面积<input type="number"></label><button id="go">计算</button>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(requireSession(req, page));
      return;
    }
    if (req.url !== '/chat' || req.method !== 'POST') return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    const reply = { tool: 'finish', reason: '已检查', summary: '已打开页面' };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }]
    }));
  });
  let key;
  t.after(async () => {
    if (key) await discardLogin(key);
    server.close();
    if (previous === undefined) delete process.env.AUTOSTAGE_STORAGE;
    else process.env.AUTOSTAGE_STORAGE = previous;
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const ai = { mode: 'live', endpoint: origin + '/chat', model: 'fixture', key: 'local-fixture-key' };
  key = await fixtureLogin(origin, process.argv.includes('--headed'));
  await exerciseTests(origin, ai, key);
  assert.ok(requests.length);
  await verifyIsolation(key, requests, folder);
});
