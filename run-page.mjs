import { setTimeout as delay } from 'node:timers/promises';
import { observeNetwork } from './diagnostics.mjs';
import { pauseLimit } from './live.mjs';
import { documentActivity } from './live-actions.mjs';

const privateFields = 'input[type="password"]:visible, input[autocomplete="one-time-code"]:visible, input[name*="captcha" i]:visible, input[placeholder*="验证码"]:visible';

// Use the same checkpoints for a Playwright worker and a conversation browser.
// Screen previews are transient, requested by an active viewer, never attachments.
export function createPageWatch(page, url, send, signal, info) {
  if (!send) return;
  const origin = new URL(url).origin;
  let closed = false, capturing = false;
  async function sensitive() {
    try {
      return new URL(page.url()).origin !== origin || (await page.locator(privateFields).count()) > 0;
    } catch { return true; }
  }
  const timer = setInterval(async () => {
    if (closed || capturing || page.isClosed()) return;
    capturing = true;
    try {
      const reply = await send({ type: 'ping' });
      if (!reply.frame || closed) return;
      const before = page.url();
      let frame;
      if (!await sensitive()) {
        const bytes = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 1600, scale: 'css',
          mask: [page.locator('input, textarea, [contenteditable="true"]')] });
        if (before === page.url() && !await sensitive()) frame = bytes.toString('base64');
      }
      if (!closed) await send({ type: 'frame', frame });
    } catch { /* A navigation may interrupt a preview. Try again next tick. */ }
    finally { capturing = false; }
  }, 900);
  timer.unref();
  async function checkpoint(label, activity) {
    const started = Date.now(), original = info?.timeout;
    let paused = false;
    try {
      do {
        signal?.throwIfAborted();
        if (page.isClosed()) throw new Error('独立测试窗口已关闭。');
        const reply = await send({ type: paused ? 'wait' : 'arrive', label, activity, sensitive: await sensitive() });
        if (reply.stop) throw new Error(reply.expired ? '人工接管等待时间已达 10 分钟。' : '用户已结束本次执行。');
        if (!reply.wait) return paused ? Date.now() - started : 0;
        if (!paused) {
          paused = true;
          if (original) info.setTimeout(original + pauseLimit + 5000);
          await page.bringToFront().catch(() => {});
        }
        await delay(250, undefined, { signal });
      } while (true);
    } finally {
      if (paused && original) info.setTimeout(original + Date.now() - started);
    }
  }
  return {
    checkpoint, sensitive,
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.resolve(send({ type: 'closed' })).catch(() => {});
    }
  };
}

export function attachRunPage(page, info, caseNo, apiOnly = false, module) {
  const network = observeNetwork(page, caseNo);
  const { AUTOSTAGE_WATCH_PORT: port, AUTOSTAGE_WATCH_TICKET: ticket } = process.env;
  async function send(event) {
    const response = await fetch('http://127.0.0.1:' + port + '/', {
      method: 'POST', headers: { Authorization: 'Bearer ' + ticket },
      body: JSON.stringify(event), redirect: 'error', signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) throw new Error('与本机执行面板的连接已中断。');
    return response.json();
  }
  const watch = ticket && caseNo && !apiOnly
    ? createPageWatch(page, info.project.use.baseURL, send, undefined, info) : undefined;
  return {
    network, watch,
    async beforeStep(step, number, count) {
      if (!watch) return;
      let target = step.target;
      if (!target && step.selector && page.url() !== 'about:blank') {
        const name = await page.locator(step.selector).first().evaluate(element => {
          const label = element.getAttribute('aria-label') || element.labels?.[0]?.innerText
            || element.getAttribute('placeholder') || element.getAttribute('title')
            || (element.matches('button,a,[role=button],[role=tab]') && element.innerText);
          return label ? label.trim().slice(0, 80) : '';
        }, undefined, { timeout: 300 }).catch(() => '');
        if (name) target = { name };
      }
      const activity = documentActivity({ ...step, target }, number, module, info.title);
      const label = '用例 ' + caseNo + ' · 步骤 ' + number + ' / ' + count;
      if (page.url() === 'about:blank') await send({ type: 'activity', activity, label });
      else await watch.checkpoint(label, activity);
      return { label, activity };
    },
    async completed(current) {
      if (current) await send({ type: 'completed', activity: current.activity, outcome: '已执行' });
    },
    async stopped() { return ticket && (await send({ type: 'ping' })).stop; },
    async finish() {
      network.close();
      await watch?.close();
      await info.attach('autostage-network', { body: Buffer.from(JSON.stringify(network.data)), contentType: 'application/json' });
    }
  };
}
