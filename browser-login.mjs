import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';
import { browserOptions } from './browser-options.mjs';
import { assertBusinessPage, restoreLogin } from './login-runtime.mjs';

const sessions = new Map();
const pendingLifetime = 10 * 60_000;
const readyLifetime = 2 * 60 * 60_000;
const token = () => randomBytes(32).toString('hex');

function targetURL(address) {
  const url = typeof address === 'string' && URL.parse(address);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2000)
    throw new Error('请填写有效的 HTTP 或 HTTPS 测试网址，不要在网址中携带账号和密码。');
  if (/[?&#](?:code|(?:access_|id_|refresh_)?token|ticket|auth|session_?id|password|api_?key|samlresponse)=/i.test(url.href))
    throw new Error('网址中含有认证参数，请进入不含凭据的业务页面再试。');
  return url;
}

function describe(item) {
  return { status: item.snapshot ? 'ready' : 'pending', origin: item.origin, expires: item.expires };
}
function get(key) {
  const item = sessions.get(key);
  if (!item || item.expires <= Date.now()) {
    if (item) void discardLogin(key);
    throw new Error('独立登录窗口已关闭或登录态已过期，请重新独立登录。');
  }
  return item;
}

export async function discardLogin(key) {
  const item = sessions.get(key);
  sessions.delete(key);
  if (item) {
    clearTimeout(item.timer);
    await item.browser?.close().catch(() => {});
  }
  return { status: 'closed' };
}

function expire(item, key, ms) {
  clearTimeout(item.timer);
  item.expires = Date.now() + ms;
  item.timer = setTimeout(() => void discardLogin(key), ms);
  item.timer.unref();
}

// A brand-new Chromium process, with no connection to an existing desktop profile.
// Only the human interacts with this window. Never record screenshots or keystrokes here.
export async function openLogin(address, launch = () => chromium.launch(browserOptions(false))) {
  const url = targetURL(address);
  if ([...sessions.values()].filter(item => !item.snapshot).length >= 3)
    throw new Error('已有多个独立登录窗口，请先完成或取消其中一个。');
  const key = token();
  const item = { origin: url.origin, url: url.href };
  sessions.set(key, item);
  expire(item, key, pendingLifetime);
  try {
    const browser = item.browser = await launch();
    browser.once('disconnected', () => {
      if (item.browser === browser) void discardLogin(key);
    });
    const context = item.context = await browser.newContext({ acceptDownloads: false, viewport: null });
    context.on('page', opened => opened.once('close', () => {
      if (item.context === context && !context.pages().length) void discardLogin(key);
    }));
    const page = await context.newPage();
    await page.goto(url.href, { waitUntil: 'commit', timeout: 30000 });
    get(key);
    return { ...describe(item), key };
  } catch (error) {
    await discardLogin(key);
    if (error.message.includes("Executable doesn't exist"))
      throw new Error('缺少完整 Chromium 浏览器，请在 AutoStage-node 运行 npm run browser:install。');
    throw new Error('无法打开独立登录窗口，请确认本机有桌面环境，且测试地址可访问。');
  }
}

async function snapshotFor(item) {
  const pages = item.context.pages().filter(page => URL.parse(page.url())?.origin === item.origin);
  if (!pages.length) throw new Error('请在独立窗口完成登录，并返回 ' + item.origin + ' 下的目标页面。');
  if (pages.length > 1) throw new Error('独立窗口中有多个同源页面，请只保留要测试的页面。');
  const [page] = pages;
  await assertBusinessPage(page);
  const session = await page.evaluate(origin =>
    location.origin === origin ? Object.entries(sessionStorage) : null, item.origin);
  if (!session || URL.parse(page.url())?.origin !== item.origin) throw new Error('登录页面正在跳转，请稍后重试。');
  const storage = await item.context.storageState({ indexedDB: true });
  // Do not copy data from a separate identity provider, even if single sign-on used it.
  storage.origins = storage.origins.filter(({ origin }) => origin === item.origin);
  const host = new URL(item.origin).hostname;
  storage.cookies = storage.cookies.filter(({ domain }) =>
    domain === host || (domain.startsWith('.') && (domain.slice(1) === host || host.endsWith(domain))));
  if (!storage.cookies.length && !session.length && !storage.origins.some(s => s.localStorage.length || s.indexedDB?.length))
    throw new Error('没有找到可复用的登录态，请完成登录后再确认。');
  return { snapshot: { origin: item.origin, storage, session }, current: page.url() };
}

// Check the selected address in a disposable context before closing the human's window.
async function verify(item, snapshot, url) {
  const context = await item.browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' });
  try {
    await restoreLogin(context, snapshot);
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
    if (!response?.ok() || URL.parse(page.url())?.origin !== item.origin)
      throw new Error('登录态验证失败，请回到原站点的业务页面再试。');
    await assertBusinessPage(page);
  } finally {
    await context.close().catch(() => {});
  }
}

export async function confirmLogin(key, useCurrent) {
  const item = get(key);
  if (item.snapshot || item.checking) throw new Error('登录态已确认或正在验证。');
  item.checking = true;
  try {
    const { snapshot, current } = await snapshotFor(item);
    const url = targetURL(useCurrent ? current : item.url);
    if (url.origin !== item.origin) throw new Error('请选择同源业务页面。');
    await verify(item, snapshot, url.href);
    get(key);
    const browser = item.browser;
    delete item.context;
    delete item.browser;
    delete item.url;
    item.snapshot = snapshot;
    expire(item, key, readyLifetime);
    await browser.close().catch(() => {});
    return { ...describe(item), url: url.href };
  } catch (error) {
    if (/^[\u4e00-\u9fff]/.test(error.message)) throw error;
    throw new Error('暂时无法验证登录态，请等业务页面加载完成后再试。');
  } finally { item.checking = false; }
}

export function loginStatus(key) { return describe(get(key)); }

export function loginFor(key, address) {
  if (key === undefined) return undefined;
  const item = get(key);
  if (!item.snapshot) throw new Error('请先在独立窗口完成登录并确认。');
  if (targetURL(address).origin !== item.origin) throw new Error('登录态与测试网址不同源，请为目标站点单独登录。');
  return item.snapshot;
}

// Playwright workers run in separate processes. Give each
// invocation a short-lived, loopback-only channel. Neither Playwright config nor
// its reports or command lines contain the cookies, IndexedDB or web storage.
export async function withLoginEnvironment(snapshot, work) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.AUTOSTAGE_LOGIN_TICKET;
  delete env.AUTOSTAGE_LOGIN_PORT;
  env.AUTOSTAGE_LOGIN_HOOK = new URL('./login-runtime.mjs', import.meta.url).href;
  if (!snapshot) return work(env);
  const ticket = token();
  const server = createServer((req, res) => {
    if (req.headers.origin || req.method !== 'GET' || req.url !== '/' || req.headers.authorization !== 'Bearer ' + ticket)
      return res.writeHead(403).end();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(JSON.stringify(snapshot));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  env.AUTOSTAGE_LOGIN_TICKET = ticket;
  env.AUTOSTAGE_LOGIN_PORT = String(server.address().port);
  try {
    return await work(env);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
