import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { conversationInput } from './conversation.mjs';
import { actOnPage, observePage } from './exploration-browser.mjs';

test('对话接受公开网址和已打开的标签页，拒绝旧客户端发送的站点登录信息', () => {
  const request = { url: 'http://fixture.test/', messages: [{ role: 'user', content: '查看页面' }], ai: { mode: 'live' } };
  assert.equal(conversationInput(request).url, request.url);
  assert.equal(conversationInput(request).explorationLevel, 'standard');
  assert.equal(conversationInput({ ...request, explorationLevel: 'deep' }).explorationLevel, 'deep');
  assert.throws(() => conversationInput({ ...request, explorationLevel: 'enhanced' }), /已停用.*探索测试.*深度探索/);
  assert.throws(() => conversationInput({ ...request, explorationLevel: 'unlimited' }), /explorationLevel/);
  const tabRequest = { appOrigin: 'http://localhost:5173', nonce: randomUUID() };
  assert.deepEqual(conversationInput({ ...request, tabRequest }).tabRequest, tabRequest);
  assert.throws(() => conversationInput({ ...request, login: { account: 'tester', password: 'fixture' } }), /已取消站点登录/);
});

test('自定义下拉框输入后保留焦点，命中表格之后的可见候选，并核对选中状态', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://fixture.test/';
  const body = `<input id="person" role="combobox" aria-label="人员" aria-expanded="false">
    <label><input type="checkbox" checked>按人员</label>
    <div>${'<button>表格单元</button>'.repeat(225)}</div>
    <ul id="choices" role="listbox" hidden>
      <li role="option" aria-selected="false">林晓</li>
      <li role="option" aria-disabled="true">暂不可选</li>
      <li role="option">删除记录</li>
    </ul>
    <script>
      const field = document.querySelector('#person');
      const choices = document.querySelector('#choices');
      field.oninput = () => { choices.hidden = false; field.setAttribute('aria-expanded', 'true'); };
      field.onblur = () => { choices.hidden = true; field.value = ''; };
      choices.onmousedown = event => event.preventDefault();
      choices.onclick = event => event.target.setAttribute('aria-selected', 'true');
    </script>`;
  await page.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body }));
  await page.goto(url);
  const first = await observePage(page, url);
  assert.equal(first.controls[1].checked, true);
  assert.ok(!first.controls.some(control => control.role === 'option'));
  await actOnPage(page, { tool: 'fill', target: 'c1', value: '林' }, first, url);
  const open = await observePage(page, url);
  assert.ok(open.truncated);
  assert.equal(open.controls.find(control => control.id === 'c1').value, '林');
  const choices = open.controls.filter(control => control.role === 'option');
  assert.equal(choices.length, 3);
  const click = index => actOnPage(page, { tool: 'click', target: choices[index].id }, open, url);
  await assert.rejects(click(1), /不可用/);
  await assert.rejects(click(2), /可能保存、删除/);
  await click(0);
  const selected = await observePage(page, url);
  assert.equal(selected.controls.find(control => control.id === choices[0].id).selected, 'true');
  await page.getByRole('option').first().evaluate(element => { element.textContent = '另一位成员'; });
  await assert.rejects(click(0), /页面控件已变化/);
});

test('探索观察隐藏密码值，遇到密码输入框时提示独立登录', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const url = 'http://fixture.test/';
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<input type="password" value="fixture">' }));
    await page.goto(url);
    const snapshot = await observePage(page, url);
    const field = snapshot.controls[0];
    assert.equal(field.value, '[已隐藏]');
    await assert.rejects(actOnPage(page, { tool: 'fill', target: field.id, value: 'other' }, snapshot, url), /独立登录/);
    assert.equal(await page.locator('input').inputValue(), 'fixture');
  } finally {
    await browser.close();
  }
});

test('组件下拉使用可见的候选和已选内容，排除占位提示和零尺寸镜像', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://fixture.test/';
  await page.route(url, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <div class="el-autocomplete"><input placeholder="人员筛选"></div>
    <ul class="el-autocomplete-suggestion__list"><li>成员甲</li></ul>
    <div class="el-select"><input readonly>
      <span class="el-select__selected-item is-transparent">请选择</span>
      <span class="el-select__selected-item">已选成员</span>
    </div>
    <div role="option" style="height:0;width:0;overflow:hidden">镜像</div>
    <div class="ant-select-item-option ant-select-item-option-selected">成员乙</div>
    <select><option>第一项</option><option selected>第二项</option></select>` }));
  await page.goto(url);
  const { controls } = await observePage(page, url);
  assert.equal(controls[0].role, 'combobox');
  assert.equal(controls.find(control => control.readonly).selectedText, '已选成员');
  assert.deepEqual(controls.filter(control => control.role === 'option').map(option => option.label), ['成员甲', '成员乙']);
  assert.equal(controls.find(control => control.label === '成员乙').selected, true);
  assert.deepEqual(controls.find(control => control.tag === 'select').options.map(option => option.selected), [false, true]);
});
