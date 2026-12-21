async function captureEvidence(page: any, info: any, name: string, selector?: string) {
  try {
    if (page.isClosed() || (page.url() === 'about:blank' && !['请求资料', '响应资料'].includes(name))) throw new Error('页面尚未打开，未保存空白截图');
    await page.waitForLoadState('domcontentloaded', { timeout: 6000 });
    if (selector) await page.locator(selector).first().waitFor({ state: 'visible', timeout: 6000 });
    await page.waitForFunction(() => {
      const body = document.body;
      return !!body && (body.innerText.trim().length > 0 || [...body.querySelectorAll('input,button,img,canvas,svg')]
        .some(element => element.getBoundingClientRect().width > 0));
    }, undefined, { timeout: 6000 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await info.attach(name, { body: await page.screenshot({ animations: 'disabled', timeout: 4000,
      mask: [page.locator('input[type=password]')] }), contentType: 'image/png' });
    await info.attach('截图上下文 ' + name, { body: JSON.stringify({ url: page.url(), title: await page.title() }), contentType: 'application/json' });
  } catch (error: any) {
    await info.attach('截图说明 ' + name, { body: error.message, contentType: 'text/plain' });
  }
}
