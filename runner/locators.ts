// Semantic identities are authoritative. Never fall back to an old positional
// selector when its business identity cannot be resolved unambiguously.
async function resolveStepLocator(page: import('@playwright/test').Page, step: any, info: import('@playwright/test').TestInfo) {
  const target = step.target;
  let locator;
  const scope = target?.dialog ? page.getByRole('dialog', { name: target.dialog, exact: true }) : page;
  if (target?.dialog) {
    try { await scope.waitFor({ state: 'visible', timeout: 6000 }); }
    catch { throw new Error(`定位失败：弹窗“${target.dialog}”未出现或不唯一。`); }
  }
  if (!target) locator = page.locator(step.selector);
  else if (target.kind === 'role') locator = scope.getByRole(target.role, { name: target.name, exact: true });
  else if (target.kind === 'label') locator = scope.getByLabel(target.name, { exact: true });
  else if (target.kind === 'text') locator = scope.getByText(target.name, { exact: true });
  else if (target.kind === 'labelValue') locator = scope.getByText(target.name, { exact: true }).locator('..').locator(':scope > ' + target.tag);
  else if (target.kind === 'tableCell') {
    const normalize = (value: string) => value.replace(/\s+/g, '');
    const deadline = Date.now() + 6000;
    let problem = '表格尚未出现';
    while (Date.now() < deadline) {
      const tables = scope.locator(target.tableSelector || 'table');
      const matches = [];
      for (const table of await tables.all()) {
        if (!await table.isVisible()) continue;
        const headers = await table.locator('thead tr').first().locator('th,td').allTextContents();
        const columns = headers.flatMap((header: string, index: number) => normalize(header) === normalize(target.column) ? [index] : []);
        if (columns.length !== 1) { problem = `列“${target.column}”匹配 ${columns.length} 项`; continue; }
        const rows = table.locator('tbody tr').filter({ has: page.getByText(target.row, { exact: true }) });
        for (const row of await rows.all()) {
          const cell = row.locator(':scope > th, :scope > td').nth(columns[0]);
          matches.push(target.control !== false ? cell.locator('input:not([type=hidden]),textarea,select') : cell);
        }
      }
      const candidates = [];
      for (const match of matches) for (const candidate of await match.all()) if (await candidate.isVisible()) candidates.push(candidate);
      if (candidates.length === 1) { locator = candidates[0]; break; }
      if (candidates.length > 1) throw new Error(`定位歧义：${target.row} / ${target.column} 匹配 ${candidates.length} 个可见元素，未执行操作。`);
      problem = `未找到 ${target.row} / ${target.column}；${problem}`.slice(0, 350);
      await page.waitForTimeout(150);
    }
    if (!locator) throw new Error(`定位超时：${problem}`);
  }
  if (!locator) throw new Error('定位失败：不支持的目标描述。');
  if (!['count', 'texts'].includes(step.action)) {
    try { await locator.waitFor({ state: 'visible', timeout: 6000 }); }
    catch { throw new Error(`定位失败：${JSON.stringify(target ?? step.selector)} 未出现、不可见或匹配多个元素。`); }
  }
  if (target) await info.attach('定位依据', { contentType: 'application/json', body: JSON.stringify({ target, originalSelector: step.selector, strategy: '按业务含义重新定位' }) });
  return locator;
}
