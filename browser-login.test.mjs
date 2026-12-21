import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';
import { openLogin, loginStatus, loginFor, discardLogin, confirmLogin, withLoginEnvironment } from './browser-login.mjs';
import { restoreWorkerLogin } from './login-runtime.mjs';

test('仅允许正常 HTTP 地址，拒绝失效的登录引用和携带凭据的网址', async () => {
  for (const url of ['file:///example', 'https://user:password@localhost/', 'http://localhost/?token=value',
    'https://localhost/auth#access_token=value', 'https://localhost/#/auth?code=abc']) {
    await assert.rejects(openLogin(url, () => assert.fail('不能启动浏览器')), /网址/);
  }
  assert.equal(loginFor(undefined, 'http://localhost'), undefined);
  assert.throws(() => loginFor('expired', 'http://localhost'), /过期/);
});

test('取消或手动关闭登录窗口会释放浏览器，登录引用立即失效', async t => {
  const server = createServer((req, res) => res.end('<h1>fixture</h1>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  let browser;
  const launch = async () => (browser = await chromium.launch());
  const first = await openLogin(url, launch);
  t.after(() => discardLogin(first.key));
  await assert.rejects(confirmLogin(first.key, true), /没有找到/);
  await discardLogin(first.key);
  assert.equal(browser.isConnected(), false);
  assert.throws(() => loginStatus(first.key), /过期/);
  const second = await openLogin(url, launch);
  t.after(() => discardLogin(second.key));
  await browser.contexts()[0].pages()[0].close();
  assert.throws(() => loginStatus(second.key), /过期/);
});

test('登录传递只在任务期间生效，浏览器页面和未授权请求不能读取', async () => {
  const state = { origin: 'http://localhost', storage: { cookies: [], origins: [] }, session: [['demo', 'fixture-value']] };
  let address;
  await withLoginEnvironment(state, async env => {
    address = 'http://127.0.0.1:' + env.AUTOSTAGE_LOGIN_PORT + '/';
    assert.equal((await fetch(address)).status, 403);
    const headers = { Authorization: 'Bearer ' + env.AUTOSTAGE_LOGIN_TICKET };
    assert.equal((await fetch(address, { headers: { ...headers, Origin: state.origin } })).status, 403);
    assert.deepEqual(await (await fetch(address, { headers })).json(), state);
    assert.ok(!JSON.stringify(env).includes('fixture-value'));
    const names = ['AUTOSTAGE_LOGIN_PORT', 'AUTOSTAGE_LOGIN_TICKET'];
    const previous = new Map(names.map(name => [name, process.env[name]]));
    try {
      process.env.AUTOSTAGE_LOGIN_PORT = env.AUTOSTAGE_LOGIN_PORT;
      process.env.AUTOSTAGE_LOGIN_TICKET = env.AUTOSTAGE_LOGIN_TICKET;
      await assert.rejects(restoreWorkerLogin({}, 'http://localhost:4567/'), /不匹配/);
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
  await assert.rejects(fetch(address));
});
