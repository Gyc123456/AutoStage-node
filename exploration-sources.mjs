// Keep the parsed originals intact. Exploration retrieves bounded excerpts on demand.
export function sourceCatalog(sources) {
  return sources.map((source, index) => ({ id: index + 1, name: source.name, characters: source.content.length,
    preview: source.content.slice(0, 900) }));
}

export function readSource(sources, id, offset = 0) {
  const source = sources[id - 1];
  if (!source || !Number.isInteger(offset) || offset < 0 || offset >= source.content.length) throw new Error('文件或字符位置不存在。');
  const end = Math.min(offset + 6000, source.content.length);
  return { file: id, name: source.name, offset, end, total: source.content.length,
    content: source.content.slice(offset, end), nextOffset: end < source.content.length ? end : null };
}

export function searchSources(sources, query, file) {
  const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) throw new Error('请提供检索词。');
  const results = [];
  for (const [index, source] of sources.entries()) {
    if (file && file !== index + 1) continue;
    let offset = 0;
    for (const line of source.content.split('\n')) {
      const score = terms.filter(term => line.toLowerCase().includes(term.toLowerCase())).length;
      if (score) results.push({ file: index + 1, name: source.name, offset, score,
        excerpt: line.slice(Math.max(0, line.toLowerCase().indexOf(terms.find(term => line.toLowerCase().includes(term.toLowerCase())).toLowerCase()) - 100), Math.max(0, line.toLowerCase().indexOf(terms.find(term => line.toLowerCase().includes(term.toLowerCase())).toLowerCase()) - 100) + 350) });
      offset += line.length + 1;
    }
  }
  results.sort((a, b) => b.score - a.score || a.file - b.file || a.offset - b.offset);
  return { query, matches: results.length, results: results.slice(0, 12), note: '摘录非完整文件，可用 file 和 offset 继续读取；无匹配不代表资料无此规则。' };
}
