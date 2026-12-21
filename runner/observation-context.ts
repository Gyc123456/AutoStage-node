// Capture names from the live element so repeated table inputs remain distinguishable.
async function observationContext(locator: import('@playwright/test').Locator) {
  return locator.evaluate(element => {
    const compact = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 250);
    const cell = element.closest('td,th');
    const row = cell?.parentElement as HTMLTableRowElement | null;
    const table = element.closest('table') as HTMLTableElement | null;
    const column = cell && table ? compact(table.querySelector('thead tr')?.children[(cell as HTMLTableCellElement).cellIndex]?.textContent) : '';
    const rowName = row ? compact(row.querySelector('th')?.textContent || row.cells[0]?.textContent) : '';
    const field = element as HTMLInputElement;
    const name = compact(element.getAttribute('aria-label') || field.labels?.[0]?.textContent || element.getAttribute('placeholder') || element.getAttribute('name'));
    const target = [rowName, column].filter(Boolean).join(' · ') || name || compact(element.textContent) || '未命名页面元素';
    if (element.tagName !== 'TABLE') return { target, row: rowName, column };
    const headers = [...element.querySelectorAll('thead tr:first-child th,thead tr:first-child td')].slice(0, 30).map(el => compact(el.textContent));
    const rows = [...element.querySelectorAll('tbody tr')];
    return { target: compact(table?.caption?.textContent || table?.getAttribute('aria-label')) || '页面数据表',
      table: { headers, totalRows: rows.length, rows: rows.slice(0, 20).map(row => [...row.children].slice(0, 30).map(cell => {
        const inputs = [...cell.querySelectorAll('input,textarea,select')] as HTMLInputElement[];
        return inputs.length ? inputs.map(input => input.type === 'password' ? '已隐藏' : compact(input.value)).join('；') : compact(cell.textContent);
      })) } };
  }, undefined, { timeout: 500 }).catch(() => ({ target: '目标元素未能读取' }));
}
