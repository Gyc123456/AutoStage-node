import { test, expect, type Page, type APIRequestContext, type TestInfo } from '@playwright/test';

test.beforeEach(async ({ context, baseURL }) => {
  if (!process.env.AUTOSTAGE_LOGIN_TICKET) return;
  const { restoreWorkerLogin } = await import(process.env.AUTOSTAGE_LOGIN_HOOK!);
  await restoreWorkerLogin(context, baseURL);
});

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

async function screenshot(page: Page, info: TestInfo, name: string) {
  await captureEvidence(page, info, name);
}

type Step = {
  action: string;
  description?: string;
  expectation?: number;
  selector?: string;
  target?: any;
  path?: string;
  method?: string;
  value?: string;
  expected?: any;
  property?: string;
  body?: Record<string, unknown>;
  status?: number;
  check?: { field: string; equals: unknown };
  observe?: string;
};

function fieldAt(value: unknown, path: string) {
  return path.split('.').reduce((current: any, part) =>
    current != null && Object.hasOwn(Object(current), part) ? current[part] : undefined, value);
}

async function record(info: TestInfo, index: number, label: string, value: unknown, detail: Record<string, unknown> = {}) {
  const content = JSON.stringify(value ?? null).slice(0, 1500);
  await info.attach('观察值 ' + (index + 1), {
    body: JSON.stringify({ label, content, stepIndex: index + 1, ...detail }),
    contentType: 'application/json'
  });
}

async function assertBusiness(info: TestInfo, check: () => unknown) {
  try {
    await check();
  } catch (error) {
    info.annotations.push({ type: 'autostage-assertion-failed' });
    throw error;
  }
}

async function execute(steps: Step[], baseURL: string, request: APIRequestContext, info: TestInfo, page?: Page, tracking?: any) {
  const origin = new URL(baseURL).origin;
  if (page) {
    await page.context().route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      tracking?.network.block(route.request());
      return route.abort();
    });
  }
  let beforeCaptured = false;
  for (const [index, step] of steps.entries()) {
    tracking?.network.step(index + 1);
    const firstAction = page && step.action !== 'goto' && step.action !== 'request' && !beforeCaptured;
    if (page && firstAction && page.url() === 'about:blank') {
      const response = await page.goto(baseURL);
      if ((response?.status() ?? 0) >= 400 || new URL(page.url()).origin !== origin) throw new Error('目标页面无法打开');
    }
    const watch = tracking?.watch;
    const current = await tracking?.beforeStep(step, index + 1, steps.length);
    if (page && firstAction) {
      await captureEvidence(page, info, '执行前', step.target ? undefined : step.selector);
      beforeCaptured = true;
    }
    await test.step((index + 1) + ' · ' + (step.description || step.action + ' ' + (step.selector ?? step.path ?? '')), async () => {
      if (step.action === 'goto' || step.action === 'request') {
        const target = new URL(step.path!, baseURL);
        if (target.origin !== origin || target.username || target.password) throw new Error('目标超出测试站点');
        if (step.action === 'goto') {
          const response = await page!.goto(target.href);
          if (new URL(page!.url()).origin !== origin || (response?.status() ?? 0) >= 400) {
            throw new Error('页面无法打开，请核对测试地址和权限。');
          }
          if (watch && index === steps.length - 1) await watch.checkpoint(current.label + ' · 核对页面',
            { ...current.activity, action: '核对已打开的页面' });
          if (beforeCaptured && (!watch || !await watch.sensitive())) await screenshot(page!, info, '页面跳转后');
          else if (index === steps.length - 1) await screenshot(page!, info, '执行前');
        } else {
          const started = Date.now();
          const response = await (page ? page.context().request : request).fetch(target.href, {
            method: step.method, data: step.body, maxRedirects: 0, timeout: 8000
          }).catch(error => {
            tracking?.network.api(step.method, target.href, undefined, step.status, started, /timed?[\s_-]?out/i.test(error.message));
            throw error;
          });
          tracking?.network.api(step.method, target.href, response.status(), step.status, started);
          try {
            await record(info, index, '接口状态码', response.status(), { target: `${step.method} ${step.path} · 状态码`, expected: step.status,
              ...(step.status === undefined ? {} : { result: response.status() === step.status ? 'passed' : 'failed' }) });
            if (step.status !== undefined) {
              await assertBusiness(info, () => expect(response.status()).toBe(step.status));
            }
            if (step.check || step.observe) {
              const body = await assertResponseJson(response, info, Boolean(step.check));
              if (step.observe) await record(info, index, '响应字段', fieldAt(body, step.observe), { target: `接口 ${step.path} · ${step.observe}` });
              if (step.check) {
                const actual = fieldAt(body, step.check.field);
                let matched = false;
                try { await assertBusiness(info, () => expect(actual).toEqual(step.check!.equals)); matched = true; }
                finally { await record(info, index, '响应字段', actual, { target: `接口 ${step.path} · ${step.check.field}`, expected: step.check.equals, result: matched ? 'passed' : 'failed' }); }
              }
            }
          } finally {
            await response.dispose();
          }
        }
        return;
      }
      const locator = await resolveStepLocator(page!, step, info);
      switch (step.action) {
        case 'click': await locator.click(); break;
        case 'fill': await locator.fill(step.value!); break;
        case 'select': await locator.selectOption(step.value!); break;
        case 'blur': await locator.blur(); break;
        case 'visible': await assertBusiness(info, () => expect(locator).toBeVisible()); break;
        case 'editable':
        case 'readonly':
        case 'enabled':
        case 'count':
        case 'texts': {
          let matched = false;
          const actual = async () => step.action === 'count' ? locator.count()
            : step.action === 'texts' ? locator.allTextContents()
            : step.action === 'editable' ? locator.isEditable()
            : step.action === 'enabled' ? locator.isEnabled()
            : locator.evaluate((element: any) => Boolean(element.readOnly || element.getAttribute('aria-readonly') === 'true'));
          try {
            await assertBusiness(info, async () => {
              if (step.action === 'count') await expect(locator).toHaveCount(step.expected);
              else if (step.action === 'texts') await expect(locator).toHaveText(step.expected);
              else if (step.action === 'editable') await expect(locator).toBeEditable({ editable: step.expected });
              else if (step.action === 'enabled') await expect(locator).toBeEnabled({ enabled: step.expected });
              else await expect.poll(actual).toBe(step.expected);
            });
            matched = true;
          } finally {
            await record(info, index, '属性或集合检查', await actual().catch(() => null), {
              target: step.description || JSON.stringify(step.target ?? step.selector), expected: step.expected, result: matched ? 'passed' : 'failed' });
          }
          break;
        }
        case 'text':
        case 'value': {
          let matched = false;
          try {
            await assertBusiness(info, () => step.action === 'value' ? expect(locator).toHaveValue(step.expected!) : expect(locator).toHaveText(step.expected!));
            matched = true;
          } finally {
            const value = await (step.action === 'value' ? locator.inputValue({ timeout: 500 }) : locator.innerText({ timeout: 500 })).catch(() => null);
            await record(info, index, step.action === 'value' ? '输入值检查' : '文字检查', value,
              { ...await observationContext(locator), selector: step.selector, expected: step.expected, result: matched ? 'passed' : 'failed' });
          }
          break;
        }
        case 'observe': {
          const value = step.property === 'value' ? await locator.inputValue() : await locator.innerText();
          const context = await observationContext(locator);
          await record(info, index, step.property === 'value' ? '输入值记录' : '文字记录', context.table ? `已采集 ${context.table.totalRows} 行表格` : value,
            { ...context, selector: step.selector });
          break;
        }
      }
    });
    await tracking?.completed(current);
  }
}

async function assertResponseJson(response: { json(): Promise<unknown> }, info: TestInfo, hasCheck: boolean) {
  try { return await response.json(); } catch {
    if (hasCheck) info.annotations.push({ type: 'autostage-assertion-failed' });
    throw new Error('响应无法解析为 JSON。');
  }
}

function defineCases(cases: Array<{module?: string; title: string; blocked?: string; steps: Step[]}>) {
  for (const [index, item] of cases.entries()) {
    const title = '[' + (index + 1) + '] ' + item.title;
    if (item.blocked) {
      test.skip(title, () => {});
    } else {
      test(title, async ({ page, request, baseURL }, info) => {
        const apiOnly = item.steps.every(step => step.action === 'request');
        const hook = process.env.AUTOSTAGE_RUN_HOOK;
        const tracking = hook ? (await import(hook)).attachRunPage(page, info, index + 1, apiOnly, item.module) : undefined;
        if (await tracking?.stopped()) {
          await tracking.finish();
          test.skip(true, '已结束本次接管，跳过未执行的用例。');
        }
        if (apiOnly) {
          await page.setContent('<meta charset="utf-8"><h1>' + escapeHtml(item.title) +
            '</h1><h2>请求资料</h2><pre>' + escapeHtml(JSON.stringify(item.steps, null, 2)) + '</pre>');
          await screenshot(page, info, '请求资料');
        }
        try {
          await execute(item.steps, baseURL!, process.env.AUTOSTAGE_LOGIN_TICKET ? page.context().request : request,
            info, apiOnly ? undefined : page, tracking);
          if (!apiOnly && info.config.metadata.visualCases?.includes(index)) {
            if (tracking?.watch && await tracking.watch.sensitive()) throw new Error('验证页面不进行截图比对。');
            await info.attach('期望截图', { path: info.snapshotPath('case-' + (index + 1) + '.png'), contentType: 'image/png' });
            await assertBusiness(info, () => expect(page).toHaveScreenshot('case-' + (index + 1) + '.png', {
              animations: 'disabled', mask: [page.locator('input[type=password]')]
            }));
          }
        } finally {
          await tracking?.finish();
          if (apiOnly) {
            const observations = info.attachments.filter(item => item.name.startsWith('观察值')).map(item => item.body?.toString());
            await page.setContent('<meta charset="utf-8"><h1>' + escapeHtml(item.title) +
              '</h1><h2>响应观察</h2><pre>' + escapeHtml(observations.join('\n')) + '</pre>');
          }
          if (!tracking?.watch || !await tracking.watch.sensitive()) await screenshot(page, info, apiOnly ? '响应资料' : '执行后');
        }
      });
    }
  }
}
