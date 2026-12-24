import { test } from '@playwright/test';
let tracking: any;

// Register hooks before importing the reviewed single-file test module.
test.beforeEach(async ({ page, baseURL }, info) => {
  if (process.env.AUTOSTAGE_LOGIN_TICKET) {
    const { restoreWorkerLogin } = await import(process.env.AUTOSTAGE_LOGIN_HOOK!);
    await restoreWorkerLogin(page.context(), baseURL);
  }
  const originalGoto = page.goto.bind(page);
  if (process.env.AUTOSTAGE_RUN_HOOK) {
    const { attachRunPage } = await import(process.env.AUTOSTAGE_RUN_HOOK);
    tracking = attachRunPage(page, info);
  }
  let captured = false;
  page.goto = async (...args) => {
    const response = await originalGoto(...args);
    if (!captured) {
      captured = true;
      await captureEvidence(page, info, '执行前');
    }
    return response;
  };
});
test.afterEach(async ({ page }, info) => {
  await tracking?.finish();
  tracking = undefined;
  if (page.isClosed()) return;
  if (!info.attachments.some(item => item.name === '执行后')) await captureEvidence(page, info, '执行后');
});
