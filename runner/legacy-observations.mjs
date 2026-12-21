// Enrich older records only when the generated plan establishes step order.
// Do not infer values or rewrite the archived evidence.
export function labelLegacyObservations(run, script) {
  if (run.scriptSource && run.scriptSource !== '平台生成脚本') return run;
  const marker = '\n\ndefineCases(';
  const start = script.lastIndexOf(marker);
  if (start < 0) return run;
  let cases;
  try { cases = JSON.parse(script.slice(start + marker.length).trim().replace(/\);\s*$/, '')); }
  catch { return run; }
  if (!Array.isArray(cases) || cases.length !== run.results?.length) return run;
  return { ...run, results: run.results.map((item, index) => {
    const original = cases[index];
    if (original.title !== item.title || original.steps?.some(step => step.action === 'request')) return item;
    const steps = (original.steps ?? []).map((step, index) => ({ ...step, stepIndex: index + 1 })).filter(step => step.action === 'observe');
    const observations = item.observations ?? [];
    if (!observations.every((value, i) => !value.target && steps[i]?.property === value.label)) return item;
    const tables = observations.flatMap(value => {
      if (value.label !== 'text') return [];
      try {
        const text = JSON.parse(value.content);
        if (typeof text !== 'string' || !text.includes('\t')) return [];
        const lines = text.replace(/\n(?=\()/g, ' ').split('\n');
        const headers = lines[0].split('\t');
        const dates = lines.slice(1).map(line => line.split('\t')[0].trim());
        return headers[0] === '日期' && dates.every(date => /^\d{4}-\d{2}-\d{2}$/.test(date)) ? [{ headers, dates }] : [];
      } catch { return []; }
    });
    return { ...item, observations: observations.map((value, i) => {
      const step = steps[i];
      const row = /tr:nth-(?:child|of-type)\((\d+)\)/.exec(step.selector)?.[1];
      const cell = /td:nth-(of-type|child)\((\d+)\)/.exec(step.selector);
      let target = step.description;
      // Only one unambiguous dated table; td:nth-of-type starts after the row header.
      if (!target && tables.length === 1 && row && cell) {
        const date = tables[0].dates[Number(row) - 1];
        const column = tables[0].headers[Number(cell[2]) - (cell[1] === 'child' ? 1 : 0)];
        if (date && column) target = date + ' · ' + column;
      }
      return { ...value, ...(target ? { target } : {}), selector: step.selector, stepIndex: step.stepIndex };
    }) };
  }) };
}
