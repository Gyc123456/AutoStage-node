import { summarySections } from './shared/exploration-summary.mjs';
import { safeAddress } from './diagnostics.mjs';
import { explainFinding, plainText } from './finding-explanation.mjs';

const unknown = '模块待确认';
const distinct = values => [...new Set(values.filter(Boolean))];

// Old runs contain titles and routes but no active menu. Do not infer a page
// from the test goal or from whichever page happened to be open at record time.
export function pageModule(snapshot) {
  if (snapshot?.module) return snapshot.module;
  const title = snapshot?.title?.replace(/\s+/g, ' ').trim();
  const parts = title?.split(/\s+[-–—·]\s+|\s*[|｜]\s*/).filter(Boolean) ?? [];
  const name = parts.length > 1 && /平台|系统|管理端|控制台/.test(parts[0]) ? parts.at(-1) : parts[0];
  if (name && !/^(?:document|app|loading[.]*|untitled|加载中…?)$/i.test(name) && !/^https?:/i.test(name)
      && !(parts.length === 1 && /(?:平台|管理系统)$/.test(name))) return name.slice(0, 70);
  try {
    const url = new URL(snapshot.url);
    const route = /^#\/[^/]/.test(url.hash) ? url.origin + url.hash.slice(1) : url.href;
    const path = safeAddress(route).slice(url.origin.length);
    if (path && path !== '/') return path.slice(0, 70);
  } catch {}
  return unknown;
}

export function evidenceModule(steps, ids) {
  const modules = distinct((ids ?? []).map(id => {
    const snapshot = steps.get(id)?.snapshot;
    return snapshot && pageModule(snapshot);
  }));
  return modules.join(' / ') || unknown;
}

// Preserve combined references such as R6（更正）、R8～R10、R12 in older summaries.
// A range may span several modules, so associate individual IDs before grouping.
function locateItem(item, kind, findings, rules, explanations) {
  const ids = [];
  let text = item.text, correction = '';
  if (item.rule) {
    ids.push(item.rule);
    correction = /^[（(](?:更正|已更正|复测|复测后|修正)[）)]/u.exec(text)?.[0] ?? '';
    text = text.slice(correction.length);
    while (true) {
      const next = /^\s*([、,，~～至–—-])\s*(R[1-9]\d{0,8})(?!\d)/.exec(text);
      if (!next) break;
      const begin = Number(ids.at(-1).slice(1)), end = Number(next[2].slice(1));
      if (!/[、,，]/.test(next[1])) {
        if (end <= begin || end - begin > 100) break;
        for (let n = begin + 1; n < end; n++) ids.push('R' + n);
      }
      ids.push(next[2]);
      text = text.slice(next[0].length);
    }
    text = text.replace(/^\s*[：:]\s*/, '');
  }
  const candidates = findings.filter(f => f.kind === kind);
  const groups = new Map();
  for (const id of distinct(ids)) {
    const matching = candidates.filter(f => f.ruleId === id);
    const modules = distinct(matching.map(f => f.module));
    const module = modules.join(' / ') || rules.get(id) || unknown;
    if (!groups.has(module)) groups.set(module, []);
    groups.get(module).push(id === item.rule ? id + correction : id);
  }
  if (!ids.length) {
    const matches = candidates.filter(f => f.title && text.includes(f.title));
    const modules = distinct((matches.length ? matches : candidates).map(f => f.module));
    groups.set(modules.length === 1 ? modules[0] : unknown, []);
  }
  const single = ids.length === 1 ? candidates.findLast(f => f.ruleId === ids[0]) : undefined;
  const explanation = single && explanations[single.recordedAt];
  const locations = [...groups].map(([module, rules]) => ({ module, rules }));
  if (explanation) return { ...item, locations, text: explanation.title, explanation };
  return { ...item, text: plainText(text), locations };
}

export function annotateExploration(run) {
  const ex = run.exploration;
  if (!ex) return run;
  const steps = new Map((ex.steps ?? []).map(step => [step.id, step]));
  for (const step of steps.values()) if (step.snapshot) step.module = pageModule(step.snapshot);
  const explanations = {};
  for (const finding of ex.findings ?? []) {
    finding.module = evidenceModule(steps, finding.evidence);
    if (finding.recordedAt != null) {
      const explanation = explainFinding(finding, steps);
      if (explanation) explanations[finding.recordedAt] = explanation;
    }
  }
  ex.explanations = explanations;
  const rules = new Map();
  for (const rule of ex.checklist ?? []) {
    if (rule.evidence?.runId === run.id) {
      rule.module = evidenceModule(steps, rule.evidence.steps);
      rules.set(rule.id, rule.module);
    } else if (!rule.evidence) delete rule.module;
  }
  ex.summarySections = summarySections(ex.summary || '').map(section => {
    if (!['suspected', 'passed', 'observation'].includes(section.kind)) return section;
    const items = section.items.map(item => locateItem(item, section.kind, ex.findings ?? [], rules, explanations));
    return { ...section, items };
  });
  return run;
}
