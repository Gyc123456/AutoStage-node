// Shared by the service and Playwright workers. Do not put login material in
// the Playwright configuration, generated source, step names or attachments.
export async function restoreLogin(context, snapshot) {
  if (!snapshot) return;
  await context.setStorageState(snapshot.storage);
  if (snapshot.session.length) {
    await context.addInitScript(({ origin, session }) => {
      if (location.origin !== origin || window !== window.top || sessionStorage.length) return;
      for (const [key, value] of session) sessionStorage.setItem(key, value);
    }, { origin: snapshot.origin, session: snapshot.session });
  }
}

export async function restoreWorkerLogin(context, target) {
  const { AUTOSTAGE_LOGIN_PORT: port, AUTOSTAGE_LOGIN_TICKET: ticket } = process.env;
  const response = await fetch('http://127.0.0.1:' + port + '/', {
    headers: { Authorization: 'Bearer ' + ticket }, signal: AbortSignal.timeout(10000), redirect: 'error'
  });
  if (!response.ok) throw new Error('无法读取本次测试的登录态，请重新独立登录。');
  const snapshot = await response.json();
  if (snapshot.origin !== new URL(target).origin) throw new Error('登录态与测试网址不匹配。');
  await restoreLogin(context, snapshot);
}

export async function assertBusinessPage(page) {
  const authField = 'input[type="password"]:visible, input[autocomplete="one-time-code"]:visible';
  if (await page.locator(authField).count()) {
    throw new Error('当前仍是登录或验证页面。请使用「独立登录」手动完成验证，进入目标功能页再试。');
  }
}
