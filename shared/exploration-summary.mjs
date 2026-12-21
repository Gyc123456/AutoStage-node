// Older summaries can put a numbered list after a heading or number the
// headings themselves. Match only at text boundaries to preserve dates,
// decimal values, URLs and punctuation inside a finding.
const headings = {
  疑似缺陷: 'suspected', 疑似问题: 'suspected', 发现问题: 'suspected',
  通过项: 'passed', 通过用例: 'passed', 已通过: 'passed',
  观察项: 'observation', 观察记录: 'observation',
  补充说明: 'note', 注意事项: 'note', 未覆盖与限制: 'limits', 未覆盖: 'limits'
};
const summaryTitles = {
  suspected: '疑似缺陷', passed: '通过项', observation: '观察项',
  note: '补充说明', limits: '未覆盖与限制'
};
const heading = new RegExp('^(?:#{1,4}\\s*)?(?:\\*\\*)?(' + Object.keys(headings).join('|')
  + ')(?:\\*\\*)?\\s*(?:[：:](?:\\*\\*)?|$)\\s*');
const marker = /^(?:[(（]\d{1,3}[)）]|\d{1,3}(?:[)）、]|\.\s+)|[-*•]\s+)\s*/;
const rule = /^(R\d+)(?![A-Za-z0-9])[\s：:]*/;

function chunks(text) {
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    let part = '';
    for (const fragment of line.split(/(?<=[。！？；;：:])/)) {
      const next = fragment.trimStart();
      if (part && (marker.test(next) || heading.test(next) || rule.test(next) || next.startsWith('另注意'))) {
        lines.push(part);
        part = '';
      }
      part += fragment;
    }
    if (part.trim()) lines.push(part);
  }
  return lines;
}

export function summarySections(text = '') {
  const groups = new Map();
  let kind = 'intro';
  for (const chunk of chunks(text)) {
    let body = chunk.trim().replace(marker, '');
    const label = body.match(heading);
    if (label) {
      kind = headings[label[1]];
      body = body.slice(label[0].length);
    } else if (body.startsWith('另注意')) {
      kind = 'note';
    }
    if (!body) continue;
    if (!groups.has(kind)) groups.set(kind, []);
    const items = groups.get(kind);
    if (kind === 'intro') {
      // Free-form text has no replacement labels. Keep its original numbering.
      const line = chunk.trim();
      const parts = line.length > 120 ? line.split(/(?<=[。！？；])(?=.)/) : [line];
      for (const text of parts) items.push({ text });
    } else {
      const id = body.match(rule);
      items.push(id && body.length > id[0].length
        ? { rule: id[1], text: body.slice(id[0].length) } : { text: body });
    }
  }
  return ['intro', ...Object.keys(summaryTitles)].filter(kind => groups.has(kind))
    .map(kind => ({ kind, title: summaryTitles[kind], items: groups.get(kind) }));
}
