import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { requestOrigin } from './network-access.mjs';

// Chrome publishes this endpoint when its owner enables local remote debugging.
async function connectChrome() {
  const home = homedir();
  const directory = process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Google', 'Chrome')
    : join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'google-chrome');
  try {
    const endpoint = await readFile(join(directory, 'DevToolsActivePort'), 'utf8');
    const [port, socketPath] = endpoint.trim().split(/\r?\n/);
    if (!/^\d{1,5}$/.test(port) || Number(port) > 65535 || !Number(port)) throw new Error();
    const address = /^\/devtools\/browser(?:\/[\w-]+)?$/.test(socketPath)
      ? 'ws://127.0.0.1:' + port + socketPath : 'http://127.0.0.1:' + port;
    return await chromium.connectOverCDP(address, { noDefaults: true, timeout: 30000 });
  } catch {
    throw new Error('未连接到本机 Chrome。请在已登录的 Chrome 中打开 chrome://inspect/#remote-debugging，启用远程调试，并在连接提示中选择允许。');
  }
}

export async function connectExplorationTab(targetURL, tabRequest, connect = connectChrome) {
  const owner = new URL(tabRequest.appOrigin);
  if (tabRequest.appOrigin !== requestOrigin(owner.host)) throw new Error('请从本机 AutoStage 对话测试页面发起标签页测试。');
  const target = new URL(targetURL);
  if (target.origin === owner.origin) throw new Error('请输入被测站点的网址。');
  const browser = await connect();
  try {
    // The request must originate in this Chrome profile. A run id or target URL
    // from shared history does not grant access to a tab.
    for (const context of browser.contexts()) {
      const pages = context.pages();
      const appTabs = pages.filter(page => page.url().startsWith(owner.origin + '/'));
      for (const app of appTabs) {
        const paired = await app.evaluate(({ nonce, url, origin }) => {
          const panel = document.querySelector('.conversation-flow');
          return location.origin === origin && panel?.dataset.tabRequest === nonce && panel.dataset.tabUrl === url;
        }, { nonce: tabRequest.nonce, url: targetURL, origin: owner.origin }).catch(() => false);
        if (!paired) continue;
        const siteTabs = pages.filter(page => page.url().startsWith(target.origin + '/'));
        const exact = siteTabs.filter(page => page.url() === target.href);
        const matches = exact.length ? exact : target.pathname === '/' && !target.hash && !target.search ? siteTabs : [];
        if (matches.length === 1) return { browser, page: matches[0] };
        if (matches.length > 1) throw new Error('有多个匹配的标签页，请复制需要测试的完整网址，并关闭重复的网址标签页。');
        throw new Error('未找到匹配的标签页。请在打开 AutoStage 的同一 Chrome 配置中打开业务页面，并复制地址栏中的完整网址。');
      }
    }
    throw new Error('当前 Chrome 未匹配到发起测试的页面，请在已登录站点的同一 Chrome 配置中打开 AutoStage。');
  } catch (error) {
    await browser.close();
    throw error;
  }
}
