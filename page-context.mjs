import { chromium } from '@playwright/test';
import { browserOptions } from './browser-options.mjs';
import { z } from 'zod';
import { targetSchema } from './plan.mjs';
import { observeNetwork } from './diagnostics.mjs';
import { restoreLogin, assertBusinessPage } from './login-runtime.mjs';

export const pageContextSchema = z.object({
  url: z.string().url().max(2000),
  title: z.string().max(500),
  capturedAt: z.string().datetime(),
  dom: z.string().max(24000),
  text: z.string().max(16000),
  controls: z.array(z.object({
    selector: z.string().max(300),
    tag: z.string().max(30),
    type: z.string().max(100),
    name: z.string().max(250),
    text: z.string().max(250),
    value: z.string().max(250),
    readonly: z.boolean(),
    disabled: z.boolean(),
    row: z.string().max(250),
    column: z.string().max(250),
    target: targetSchema.optional(),
    context: z.string().max(500).optional(),
  }).strict()).max(650),
  tables: z.array(z.object({
    selector: z.string().max(300),
    headers: z.array(z.string().max(250)).max(50),
    rows: z.number().int().nonnegative(),
  }).strict()).max(20),
  truncated: z.boolean(),
}).strict();

export async function capturePage(address, login) {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('请输入有效的 HTTP 或 HTTPS 测试网址。');
  }
  let browser, network;
  try {
    browser = await chromium.launch(browserOptions(true));
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    await restoreLogin(context, login);
    const page = await context.newPage();
    network = observeNetwork(page);
    page.setDefaultTimeout(10000);
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (response && response.status() >= 400) throw new Error('页面返回 HTTP ' + response.status());
    const networkReady = page.waitForLoadState('networkidle', { timeout: 5000 }).then(() => true, () => false);
    await page.waitForFunction(() => Boolean(document.body?.innerText.trim() || document.querySelector('input,button,canvas,img')), undefined, { timeout: 10000 });
    if (new URL(page.url()).origin !== url.origin) throw new Error('页面跳转到其他站点，请填写跳转后的测试网址重新采集。');
    // Wait for network and visible DOM stability concurrently instead of stacking waits.
    const domReady = page.evaluate(() => new Promise(resolve => {
      let timer;
      const finish = settled => { clearTimeout(timer); clearTimeout(deadline); observer.disconnect(); resolve(settled); };
      const schedule = () => { clearTimeout(timer); timer = setTimeout(() => finish(true), 600); };
      const observer = new MutationObserver(schedule);
      const deadline = setTimeout(() => finish(false), 5000);
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      schedule();
    }));
    const [networkSettled, stability] = await Promise.all([networkReady, domReady]);
    await assertBusinessPage(page);
    if (new URL(page.url()).origin !== url.origin) throw new Error('目标已跳转到其他站点，请先独立登录。');
    const snapshot = await page.evaluate(() => {
      const compact = (value, limit = 250) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
      function selectorFor(element) {
        for (const attribute of ['data-testid', 'id', 'name', 'aria-label']) {
          const value = element.getAttribute(attribute);
          if (!value) continue;
          const selector = element.tagName.toLowerCase() + '[' + attribute + '=' + CSS.escape(value) + ']';
          if (selector.length <= 300 && document.querySelectorAll(selector).length === 1) return selector;
        }
        const segments = [];
        let current = element;
        while (current && current !== document.documentElement) {
          const siblings = [...current.parentElement.children].filter(sibling => sibling.tagName === current.tagName);
          segments.unshift(current.tagName.toLowerCase() + ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')');
          const selector = segments.join(' > ');
          if (selector.length > 300) return '';
          if (document.querySelectorAll(selector).length === 1) return selector;
          current = current.parentElement;
        }
        return '';
      }
      const visible = element => !!element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
      const interactive = [...document.querySelectorAll('button, input:not([type=hidden]), textarea, select, a[href], [role=button], output, [role=status], [role=alert]')].filter(visible);
      const staticElements = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,th,td,label,dt,dd,legend,caption,p,span,strong,b,small,div,[role=heading]')]
        .filter(element => visible(element) && compact(element.textContent) && !element.querySelector('input,textarea,select,button')
          && (element.matches('h1,h2,h3,h4,h5,h6,th,td,dt,dd,caption,[role=heading]') || !element.children.length));
      const elements = [...new Set([...interactive, ...staticElements])];
      const controls = elements.slice(0, 650).flatMap(element => {
        const selector = selectorFor(element);
        if (!selector) return [];
        const cell = element.closest('td, th');
        const row = cell?.parentElement;
        const table = cell?.closest('table');
        const column = cell ? table?.querySelector('thead tr')?.children[cell.cellIndex]?.textContent : '';
        const rowName = compact(row?.querySelector('th')?.textContent || row?.firstElementChild?.textContent);
        const label = compact(element.getAttribute('aria-label') || element.labels?.[0]?.textContent);
        let target;
        if (table && row?.parentElement?.tagName === 'TBODY' && rowName && compact(column)) {
          const tableSelector = selectorFor(table);
          target = { kind: 'tableCell', row: rowName, column: compact(column),
            ...(!tableSelector.includes(':nth-of-type') ? { tableSelector } : {}), control: element.matches('input,textarea,select') };
        } else if (element.matches('h1,h2,h3,h4,h5,h6,[role=heading]')) {
          target = { kind: 'role', role: 'heading', name: compact(element.textContent) };
        } else if (element.matches('button,[role=button]')) {
          target = { kind: 'role', role: 'button', name: compact(element.getAttribute('aria-label') || element.textContent) };
        } else if (label && element.matches('input,textarea,select')) target = { kind: 'label', name: label };
        else if (element.matches('strong,b,output,dd') && element.previousElementSibling
          && !element.previousElementSibling.children.length && compact(element.previousElementSibling.textContent)
          && !/\d/.test(element.previousElementSibling.textContent)) {
          target = { kind: 'labelValue', name: compact(element.previousElementSibling.textContent), tag: element.tagName.toLowerCase() };
        }
        // Text locators are only for stable labels, never for numeric outputs under test.
        else if (!element.children.length && compact(element.textContent) && !/\d/.test(element.textContent)) target = { kind: 'text', name: compact(element.textContent) };
        return [{ selector, tag: element.tagName.toLowerCase(), type: compact(element.getAttribute('type'), 100),
          name: compact(element.getAttribute('aria-label') || element.labels?.[0]?.textContent || element.getAttribute('placeholder') || element.getAttribute('name')),
          text: compact(element.textContent), value: element.type === 'password' ? '' : compact(element.value),
          readonly: !!element.readOnly, disabled: !!element.disabled,
          row: rowName, column: compact(column), ...(target ? { target } : {}),
          ...(!interactive.includes(element) ? { context: compact(element.parentElement?.textContent, 500) } : {}) }];
      });
      const tables = [...document.querySelectorAll('table')].filter(visible).slice(0, 20).flatMap(table => {
        const selector = selectorFor(table);
        return selector ? [{ selector, headers: [...table.querySelectorAll('thead th, thead td')].slice(0, 50).map(cell => compact(cell.textContent)), rows: table.querySelectorAll('tbody tr').length }] : [];
      });
      const text = document.body.innerText;
      const clone = document.documentElement.cloneNode(true);
      const sourceFields = document.querySelectorAll('input, textarea, select');
      const clonedFields = clone.querySelectorAll('input, textarea, select');
      sourceFields.forEach((source, index) => {
        const field = clonedFields[index];
        if (source.type === 'password' || source.type === 'hidden') return;
        if (source.tagName === 'TEXTAREA') field.textContent = source.value;
        else if (source.tagName === 'SELECT') {
          [...field.options].forEach((option, i) => option.toggleAttribute('selected', source.options[i].selected));
        } else {
          field.setAttribute('value', source.value);
          field.toggleAttribute('checked', source.checked);
        }
      });
      clone.querySelectorAll('script, style, noscript, iframe, object, embed, input[type=hidden]').forEach(element => element.remove());
      for (const element of clone.querySelectorAll('*')) {
        for (const attribute of [...element.attributes]) {
          if (attribute.name.startsWith('on') || attribute.name === 'srcdoc') element.removeAttribute(attribute.name);
        }
        if (element.matches('input[type=password]')) element.removeAttribute('value');
      }
      return { title: document.title.slice(0, 500), text: text.slice(0, 16000), controls, tables,
        truncated: text.length > 16000 || elements.length > 650 || document.querySelectorAll('table').length > 20,
        html: '<!doctype html>\n' + clone.outerHTML };
    });
    const { html, ...details } = snapshot;
    if (html.length > 2_000_000) throw new Error('页面 DOM 超过 200 万字符，请选择具体功能页重新采集。');
    const pageContext = pageContextSchema.parse({ ...details, dom: login ? '' : html.slice(0, 24000), url: page.url(), capturedAt: new Date().toISOString(), truncated: details.truncated || html.length > 24000 || !stability || !networkSettled });
    const screenshot = await page.screenshot({ type: 'png', animations: 'disabled',
      mask: [page.locator('input[type=password]')] });
    return { html, pageContext, diagnostics: network.data, screenshot: 'data:image/png;base64,' + screenshot.toString('base64') };
  } catch (error) {
    if (error.message.includes('Executable doesn\'t exist')) throw new Error('缺少 Playwright Chromium，请在项目目录运行 npm run browser:install。');
    throw Object.assign(new Error('页面采集失败。' + error.message), { diagnostics: network?.data });
  } finally {
    network?.close();
    await browser?.close();
  }
}
