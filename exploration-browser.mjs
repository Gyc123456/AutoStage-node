import { pageModule } from './exploration-modules.mjs';
import { timeRowCounts } from './finding-explanation.mjs';

const optionSelector = [
  '[role=option]:not(option)', '.el-select-dropdown__item', '.ant-select-item-option',
  '[role=listbox] > li:not([role])', '.el-autocomplete-suggestion__list > li'
].join(',');

const candidates = [
  'input:not([type=hidden])', 'textarea', 'select', 'button', 'a[href]', '[contenteditable=true]',
  '[role=button]', '[role=combobox]', '[role=menuitem]', '[role=tab]',
  '[role=checkbox]', '[role=radio]', '[role=switch]', optionSelector
].join(',');

// Executed in the page for both discovery and the final target check.
function describeControls(elements, options) {
  const compact = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const visible = element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === 'visible';
  };
  return elements.map((element, index) => {
    if (!visible(element)) return null;
    const row = element.closest('tr');
    const cell = element.closest('td,th');
    const table = row?.closest('table');
    const column = cell ? [...(table?.querySelector('tr')?.children ?? [])][cell.cellIndex]?.textContent : '';
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute('type') || '').toLowerCase();
    const option = element.matches(options);
    const combo = element.closest('[role=combobox],.el-select,.ant-select,.el-autocomplete,[aria-haspopup=listbox],[aria-autocomplete=list],[aria-autocomplete=both]');
    const role = option ? 'option' : element.getAttribute('role') || (combo && tag === 'input' ? 'combobox' : undefined);
    const selection = combo?.closest('.el-select,.ant-select')?.querySelectorAll('.el-select__selected-item:not(.is-transparent),.ant-select-selection-item');
    const selectedText = selection && [...selection].filter(visible).map(item => item.textContent.trim()).filter(Boolean).join('、');
    const label = element.getAttribute('aria-label') || [...(element.labels ?? [])].map(label => label.textContent).join(' ')
      || element.getAttribute('placeholder') || element.textContent;
    return {
      id: 'c' + (index + 1), index, tag, type, role,
      label: compact(label, 160), value: type === 'password' ? '[已隐藏]' : compact(element.value, 200),
      disabled: Boolean(element.disabled) || element.matches('[aria-disabled=true],.is-disabled,.ant-select-item-option-disabled'),
      readonly: Boolean(element.readOnly), row: compact(row?.textContent, 160), column: compact(column, 100),
      expanded: element.getAttribute('aria-expanded') ?? combo?.getAttribute('aria-expanded') ?? undefined,
      selected: element.getAttribute('aria-selected') ?? (option ? element.matches('.is-selected,.selected,.ant-select-item-option-selected') : undefined),
      checked: element.getAttribute('aria-checked') ?? (['radio', 'checkbox'].includes(type) ? element.checked : undefined),
      pressed: element.getAttribute('aria-pressed') ?? undefined,
      selectedText: selectedText ? compact(selectedText, 200) : undefined,
      options: tag === 'select' ? [...element.options].slice(0, 40).map(item => ({
        value: item.value, label: compact(item.textContent, 100), selected: item.selected
      })) : undefined
    };
  }).filter(Boolean);
}

export function sameOriginURL(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== new URL(base).origin || url.username || url.password) throw new Error('探索仅允许在当前测试站点内导航。');
  return url.href;
}

export async function observePage(page, baseURL) {
  sameOriginURL(page.url(), baseURL);
  const state = await page.locator(candidates).evaluateAll(describeControls, optionSelector);
  // Popup lists are often mounted at the end of the document, after a large editable table.
  if (state.length > 220) {
    const priority = control => control.role === 'option' || control.expanded === 'true';
    state.sort((a, b) => Number(priority(b)) - Number(priority(a)));
  }
  const text = await page.locator('body').innerText({ timeout: 5000 });
  const title = await page.title();
  const active = await page.evaluate?.(() => {
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
    const labels = selector => [...document.querySelectorAll(selector)].filter(visible)
      .map(el => el.innerText?.trim().replace(/\s+/g, ' ')).filter(name => name && name.length <= 48 && !/^[/>›]+$/.test(name));
    const crumbs = labels('.ant-breadcrumb-link,.el-breadcrumb__inner,[aria-label="breadcrumb" i] li,[aria-label="面包屑"] li');
    if (crumbs.length) return crumbs.slice(-2).join(' / ');
    const menu = labels('nav [aria-current="page"],[role="menuitem"][aria-current="page"],.ant-menu-item-selected,.el-menu-item.is-active,nav .router-link-active,aside .router-link-exact-active');
    if (menu.length) return menu.at(-1);
    return labels('main h1,[role="main"] h1').at(0);
  }).catch(() => undefined);
  return { url: page.url(), title, module: active || pageModule({ title, url: page.url() }), timeRows: timeRowCounts(text),
    text: text.slice(0, 14000), controls: state.slice(0, 220),
    truncated: text.length > 14000 || state.length > 220, frames: page.frames().length - 1 };
}

export async function actOnPage(page, decision, snapshot, baseURL, signal) {
  const { tool, target, value } = decision;
  sameOriginURL(page.url(), baseURL);
  if (tool === 'navigate') {
    await page.goto(sameOriginURL(value, baseURL), { waitUntil: 'domcontentloaded', timeout: 15000 });
    sameOriginURL(page.url(), baseURL);
    return;
  }
  if (tool === 'scroll') { await page.mouse.wheel(0, value === 'up' ? -650 : 650); return; }
  if (tool === 'observe') { await page.waitForTimeout(1000); return; }
  const control = snapshot.controls.find(item => item.id === target);
  if (!control) throw new Error('操作目标不在最近的页面观察中，请重新观察。');
  if (control.type === 'password') throw new Error('请使用「独立登录」完成验证，无需连接已登录的标签页。');
  if (control.type === 'file') throw new Error('此输入需要用户提供本机文件。');
  const locator = page.locator(candidates).nth(control.index);
  const [current] = await locator.evaluateAll(describeControls, optionSelector);
  if (!current || ['tag', 'type', 'role', 'label', 'row', 'column'].some(field => current[field] !== control[field])) {
    throw new Error('页面控件已变化，请重新观察后再操作。');
  }
  if (current.disabled) throw new Error('该控件当前不可用，请检查前置条件。');
  signal?.throwIfAborted();
  if (['click', 'press'].includes(tool) && /删除|清空|保存|发布|付款|支付|转账|注销|授权|\b(delete|save|publish|pay|purchase|transfer)\b/i.test(control.label)) {
    throw new Error('此操作可能保存、删除或提交业务数据；本轮仅探索可观察的交互，请记录未覆盖项。');
  }
  if (tool === 'click') await locator.click({ timeout: 5000 });
  else if (tool === 'fill') {
    await locator.fill(value, { timeout: 5000 });
    signal?.throwIfAborted();
    // Blurring an autocomplete closes its popup before the next observation.
    if (control.role !== 'combobox') await locator.blur({ timeout: 5000 });
  }
  else if (tool === 'select') {
    if (control.tag !== 'select') throw new Error('请先展开自定义下拉框，再 click 可见的 option 选项。');
    await locator.selectOption(value, { timeout: 5000 });
  }
  else if (tool === 'press') {
    if (!['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Space'].includes(value)) throw new Error('不支持此按键。');
    await locator.press(value, { timeout: 5000 });
  } else throw new Error('不支持的页面操作。');
  // Account for common debounce-driven calculations before taking the next observation.
  await page.waitForTimeout(1200);
  sameOriginURL(page.url(), baseURL);
}
