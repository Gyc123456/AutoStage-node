export const batchCaseLimit = 12;

// Bound provider load and preserve input order even when responses finish out of order.
export async function mapBatches(items, work, concurrency = 2) {
  const results = new Array(items.length);
  let cursor = 0;
  let failure;
  async function worker() {
    while (!failure && cursor < items.length) {
      const index = cursor++;
      try { results[index] = await work(items[index], index); }
      catch (error) { failure ??= error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure) throw failure;
  return results;
}

export function countDraft(draft) {
  return draft.modules.reduce((total, module) => total
    + module.categories.reduce((sum, category) => sum + category.cases.length, 0), 0);
}

// Preserve every source character while preferring feature and paragraph boundaries.
export function requirementScopes(sources, limit = 2400) {
  const scopes = [];
  for (const source of sources) {
    let content = '';
    let feature = '文档开头';
    let hasBody = false;
    function flush() {
      if (content.trim()) scopes.push({ name: source.name, kind: source.kind, content, feature });
      content = '';
      hasBody = false;
    }
    for (const line of source.content.split(/(?<=\n)/)) {
      const title = line.replace(/^段落\s*\d+\s*\|\s*/, '').trim();
      const heading = /^(?:(?:FR|CAL)\d+(?:[：:]|\s+(?!(?:FR|CAL)\d+\b)\S)|[一二三四五六七八九十]+[ 、.]|#{1,6}\s)/.test(title);
      if (heading) {
        if (hasBody) flush();
        feature = title.slice(0, 150);
      }
      if (content && content.length + line.length > limit) flush();
      for (let offset = 0; offset < line.length; offset += limit) {
        const part = line.slice(offset, offset + limit);
        if (content.length + part.length > limit) flush();
        content += part;
        if (!heading && part.trim()) hasBody = true;
      }
    }
    flush();
  }
  return scopes;
}

export function requirementContext(sources, scope, limit = 24000) {
  const documents = sources.map(source => `资料：${source.name}\n${source.content}`);
  // Ordinary business documents fit in this budget. Include later examples and rules,
  // not just formula keywords: an overview must not invent "missing" inputs.
  if (documents.join('\n\n').length <= limit) return documents.join('\n\n');
  const sections = requirementScopes(sources, 4000);
  const terms = new Set((scope.feature + scope.content).match(/[\u4e00-\u9fff]{2,}/g)?.flatMap(word =>
    Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2))) ?? []);
  const ranked = sections.map((section, index) => ({ section, index,
    score: [...terms].filter(term => section.content.includes(term)).length
      + (/初始|基准|公式|计算口径|[＝=]/.test(section.content) ? 10 : 0)
      + (section.name === scope.name ? 5 : 0)
  })).sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set();
  let size = 0;
  for (const { section, index } of ranked) {
    const length = section.content.length + section.name.length + section.feature.length + 10;
    if (scope.content === section.content || size + length > limit) continue;
    selected.add(index);
    size += length;
  }
  return [...selected].sort((a, b) => a - b).map(index => {
    const section = sections[index];
    return `资料：${section.name} / ${section.feature}\n${section.content}`;
  }).join('\n');
}

export function flattenDraft(draft) {
  return draft.modules.flatMap(module => module.categories.flatMap(category =>
    category.cases.map(item => ({ module: module.title, category: category.title, ...item }))));
}

export function mergeDrafts(drafts) {
  const result = { root_title: drafts.find(draft => draft.modules.length)?.root_title ?? '测试用例', modules: [] };
  for (const draft of drafts) for (const module of draft.modules) {
    let target = result.modules.find(item => item.title === module.title);
    if (!target) {
      target = { title: module.title, categories: [] };
      result.modules.push(target);
    }
    for (const category of module.categories) {
      let group = target.categories.find(item => item.title === category.title);
      if (!group) {
        group = { title: category.title, cases: [] };
        target.categories.push(group);
      }
      group.cases.push(...category.cases);
    }
  }
  return result;
}
