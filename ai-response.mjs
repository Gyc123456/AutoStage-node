export class AIResponseError extends Error {
  constructor(message, raw = '', repairable = false, kind = 'format') {
    super(message);
    this.name = 'AIResponseError';
    this.raw = raw;
    this.repairable = repairable;
    this.kind = kind;
  }
}

function missingClosingBrackets(raw) {
  if (!/[}\]]$/.test(raw.trimEnd())) return '';
  const stack = [];
  let inString = false;
  let escaped = false;
  for (const char of raw) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      stack.push(char === '{' ? '}' : ']');
    } else if ((char === '}' || char === ']') && stack.pop() !== char) {
      return '';
    }
  }
  // Repair an omitted outer closure only. A partially written case still needs a retry.
  return !inString && stack.length <= 2 ? stack.reverse().join('') : '';
}

export function decodeAIResponse(responseText, schema, caseLimit = 40) {
  let envelope;
  try {
    envelope = JSON.parse(responseText);
  } catch {
    throw new AIResponseError('AI 接口返回的响应体不是有效 JSON，请检查接口兼容性后重试。');
  }
  const choice = envelope.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw new AIResponseError('AI 输出被截断。', '', false, 'length');
  }
  const content = choice?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new AIResponseError('AI 响应缺少有效文本，请检查模型响应格式。');
  }
  const raw = content.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '');
  let value;
  let repaired = false;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const suffix = choice.finish_reason === 'stop' ? missingClosingBrackets(raw) : '';
    if (suffix) {
      try {
        value = JSON.parse(raw + suffix);
        repaired = true;
      } catch { /* Preserve the original parse error for the retry. */ }
    }
    if (!repaired) {
      const position = /position (\d+)/.exec(error.message)?.[1];
      throw new AIResponseError('AI 返回的用例 JSON 格式错误'
        + (position ? '，字符位置 ' + position : '') + '。', content, true);
    }
  }
  let count;
  if (Array.isArray(value?.modules)) {
    count = value.modules.reduce((sum, module) => sum + (Array.isArray(module?.categories)
      ? module.categories.reduce((n, category) => n + (Array.isArray(category?.cases) ? category.cases.length : 0), 0) : 0), 0);
  } else if (Array.isArray(value?.cases)) {
    count = value.cases.length;
  }
  if (count > caseLimit) {
    const error = new AIResponseError('AI 本批返回 ' + count + ' 条测试用例，超过本批 ' + caseLimit + ' 条上限。');
    error.batchOverflow = true;
    throw error;
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.slice(0, 3).map(issue =>
      (issue.path.join('.') || '根节点') + ' ' + issue.message).join('\n');
    throw new AIResponseError('AI 返回的字段或层级不符合用例结构，请检查以下字段后重试。\n' + details,
      content, true, 'schema');
  }
  return result.data;
}
