export function displayValue(value) {
  if (value === undefined || value === null) return '未读取到内容';
  if (value === '') return '空值';
  return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}

export function decodeObservation(observation) {
  let value = observation.content;
  try { value = JSON.parse(value); } catch { /* Older or truncated records remain plain text. */ }
  return displayValue(value);
}

export function stepDescription(step) {
  if (step.description) return step.description;
  const name = /(?:aria-label|placeholder|name)=["']([^"']+)["']/.exec(step.selector ?? '')?.[1]
    ?? /(?:has-text\(|text=)["']?([^"')]+)/.exec(step.selector ?? '')?.[1];
  const target = step.target?.kind === 'tableCell' ? `“${step.target.row} · ${step.target.column}”`
    : (step.target?.name || name) ? `“${step.target?.name || name}”` : '目标页面元素';
  switch (step.action) {
    case 'goto': return `打开页面 ${step.path}`;
    case 'click': return `点击${target}`;
    case 'fill': return `在${target}中填写：${displayValue(step.value)}`;
    case 'select': return `为${target}选择：${displayValue(step.value)}`;
    case 'blur': return `结束${target}的编辑，触发计算或校验`;
    case 'visible': return `检查${target}是否可见`;
    case 'readonly': return `检查${target}${step.expected ? '只读' : '非只读'}`;
    case 'editable': return `检查${target}${step.expected ? '可编辑' : '不可编辑'}`;
    case 'enabled': return `检查${target}${step.expected ? '启用' : '禁用'}`;
    case 'count': return `检查${target}数量，应为：${step.expected}`;
    case 'texts': return `按顺序检查${target}内容，应为：${step.expected.join('、')}`;
    case 'text': return `检查${target}的文字，应为：${displayValue(step.expected)}`;
    case 'value': return `检查${target}的输入值，应为：${displayValue(step.expected)}`;
    case 'observe': return `记录${target}的${step.property === 'value' ? '输入值' : '文字'}（仅观察，不判定是否符合期望）`;
    case 'request': return `请求接口 ${step.method} ${step.path}${step.status === undefined ? '' : `，期望状态码 ${step.status}`}${step.check ? `，响应字段“${step.check.field}”应为 ${displayValue(step.check.equals)}` : ''}`;
    default: return '执行页面操作';
  }
}
