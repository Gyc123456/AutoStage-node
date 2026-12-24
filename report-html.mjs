import { readFile } from 'node:fs/promises';
import { caseScreenshots, checklistSummary, findingLabels, findingScreenshots, reviewText, ruleDetails, ruleStatusText, statusLabels } from './shared/report-data.mjs';
import { explorationEvidenceLines, levelSummary } from './shared/exploration-levels.mjs';

// The stylesheet entry identifies archives already built with this layout.
export const reportStylesheet = 'autostage-report-v3.css';
export const reportEntry = '测试报告.html';
const styles = (await Promise.all(['./report.css', './shared/report-evidence.css'].map(path =>
  readFile(new URL(path, import.meta.url), 'utf8')))).join('\n');

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
const listItems = items => items.map(item => `<li>${escape(item)}</li>`).join('');

const groupNames = { overview: '测试说明', passed: '通过用例', suspected: '疑似问题', errors: '异常问题' };

function groupedPage(title, groups, links = '') {
  const nav = Object.entries(groupNames).map(([id, name]) => `<a href="#${id}">${name}${id === 'overview' ? '' : ' · ' + groups[id].length}</a>`).join('');
  const sections = Object.entries(groupNames).map(([id, name]) => `<section class="report-group" id="${id}">
    <h2>${name}</h2>${groups[id].join('') || `<p class="group-empty">本轮没有记录${name}。</p>`}
  </section>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title><link rel="stylesheet" href="${reportStylesheet}"></head>
<body><main><header class="report-heading"><h1>${escape(title)}</h1><nav aria-label="报告目录">${nav}</nav>${links}</header>${sections}</main></body></html>`;
}

function gallery(items, evidenceUrl) {
  if (!items.length) return '';
  const figures = items.map(({ caption, file, missing }) => {
    const url = evidenceUrl(file);
    const frame = url
      ? `<a class="evidence-frame" href="${url}"><img src="${url}" loading="lazy" decoding="async" alt="${escape(caption)}"></a>`
      : `<div class="evidence-frame evidence-missing">${escape(missing || '未采集到截图')}</div>`;
    return `<figure><figcaption>${escape(caption)}</figcaption>${frame}</figure>`;
  });
  return `<div class="evidence-gallery">${figures.join('')}</div>`;
}

function card(title, content, label = '', tone = '') {
  const tag = label ? `<span class="tag ${escape(tone)}">${escape(label)}</span>` : '';
  return `<article class="report-case"><header class="case-heading"><h3>${escape(title)}</h3>${tag}</header>${content}</article>`;
}

function insights({ review, diagnostics }) {
  let html = '';
  if (review) {
    const notes = review.issues.map(issue => issue.ref + ' · ' + issue.message);
    html += '<details><summary>用例审查 · ' + escape(review.label) + ' ' + escape(review.mapped) + ' / ' + escape(review.total)
      + ' · ' + escape(review.count) + ' 项待核对</summary><p>' + escape(review.description) + '</p><ul>' + listItems(notes)
      + '</ul>' + (review.count > notes.length ? '<p>仅显示前 120 项。</p>' : '') + '</details>';
  }
  if (diagnostics) {
    const lines = diagnostics.events.map(row => [row.caseNo && '用例 ' + row.caseNo, '步骤 ' + row.step,
      row.method + ' ' + row.address, row.status && 'HTTP ' + row.status, row.hint, row.ms + ' ms', row.count > 1 && row.count + ' 次'].filter(Boolean).join(' · '));
    html += '<details><summary>网络诊断 · ' + escape(diagnostics.requests) + ' 次请求 · ' + escape(diagnostics.issues)
      + ' 条异常（含页面错误）</summary><p>最多保留 60 组。重复请求显示最长耗时，HTTP 成功仍需核对业务结果。</p><ul>'
      + listItems(lines) + '</ul></details>';
  }
  return html;
}

function overview(run, description, scene, evidenceUrl) {
  return card(run.title || '测试现场', `<p class="muted">${escape(run.baseURL)}</p>
    ${run.conversation?.scope ? `<p>${escape(run.conversation.scope)}</p>` : ''}
    ${description}${gallery([scene ?? { caption: '测试现场', missing: '本轮未采集到现场截图' }], evidenceUrl)}`);
}

function comparisonPage(run, evidenceUrl, reviewed) {
  const groups = { overview: [], passed: [], suspected: [], errors: [] };
  let scene;
  for (const item of run.results) {
    const status = reviewed ? item.status : item.automaticStatus ?? item.status;
    const expected = item.expectedResults?.length ? item.expectedResults.map((value, i) => {
      const links = item.assertionLinks?.[i];
      return links ? value + (links.length ? ' · 断言步骤 ' + links.join('、') : ' · 未关联断言') : value;
    }) : ['未提供明确期望'];
    const images = caseScreenshots(item.screenshots);
    if (!scene) {
      const first = images.find(image => evidenceUrl(image.file));
      if (first) scene = { ...first, caption: `${item.title} · ${first.caption}` };
    }
    const history = reviewed && item.manualReview ? `<p>自动结果：${escape(statusLabels[item.automaticStatus])}</p>` +
      (item.reviewHistory ?? [item.manualReview]).map(review =>
        `<p>人工判定：${escape(statusLabels[review.status])} · ${escape(review.at)}\n原因：${escape(review.reason)}</p>`).join('') : '';
    const content = `<h4>${escape(item.expectationSource || '用例期望')}</h4><ul>${listItems(expected)}</ul>
      ${item.reason ? `<pre>${escape(item.reason)}</pre>` : ''}
      ${(item.evidenceNotes ?? []).map(note => `<p class="muted">${escape(note)}</p>`).join('')}
      ${history}${gallery(images, evidenceUrl)}`;
    const group = { passed: 'passed', failed: 'errors', blocked: 'errors', pending: 'overview' }[status] ?? 'overview';
    groups[group].push(card(item.title, content, statusLabels[status] ?? status, status));
  }
  const description = `<p>共 ${run.results.length} 条用例，通过 ${groups.passed.length} 条，失败或执行受阻 ${groups.errors.length} 条，待补充 ${groups.overview.length} 条。</p>
    ${reviewed ? '<p>本报告按最新人工判定分类。判定记录列在对应用例下。</p>' : ''}`;
  groups.overview.unshift(overview(run, description + insights(run), scene, evidenceUrl));
  const links = '<a href="index.html">Playwright 执行明细</a>' + (reviewed ? ' · <a href="comparison.html">原始自动判定与截图</a>' : '');
  return groupedPage(reviewed ? '人工复核后的测试报告' : '逐用例截图与结果', groups, links);
}

function moduleLabel(item) {
  return item?.module ? '【' + item.module + '】' : '';
}

function explanationText(explanation) {
  if (!explanation) return '';
  return [explanation.detail, explanation.scope, explanation.correction].filter(Boolean).map(escape).join('<br>');
}

function moduleSummary(ex) {
  if (!ex.summarySections?.length) return escape(ex.summary);
  return ex.summarySections.map(section => {
    const lines = section.items.map(item => {
      const labels = item.locations?.map(location => [location.module, location.rules.join('、')].filter(Boolean).join(' · ')) ?? [];
      if (!labels.length && item.rule) labels.push(item.rule);
      const heading = labels.map(label => '<strong>【' + escape(label) + '】</strong>').join('');
      const decision = item.review?.manualReview ? '<strong>' + escape(reviewText(item.review.manualReview)) + '</strong><br>' : '';
      return heading + decision + (item.explanation
        ? '<strong>' + escape(item.text) + '</strong><br>' + explanationText(item.explanation) : escape(item.text));
    });
    return [section.title && '<strong>' + escape(section.title) + '</strong>', ...lines].filter(Boolean).join('<br>');
  }).join('<br>');
}

function timeline(steps, evidenceUrl) {
  const entries = steps.map(step => {
    const suffix = step.skipped ? ' · 已跳过重复操作' : step.followUp ? ' · 继续核对' : '';
    const caption = `第 ${step.id} 步 · ${moduleLabel(step)}${step.reason}${suffix}`;
    const details = { tool: step.tool, ruleId: step.ruleId, target: step.target, value: step.value, error: step.error, result: step.result };
    const url = evidenceUrl(step.screenshot);
    return `<article class="report-case"><h4>${escape(caption)}</h4>
      <details${step.error ? ' open' : ''}><summary>操作详情</summary><pre>${escape(JSON.stringify(details, null, 2))}</pre></details>
      ${url ? `<a class="step-preview" href="${url}"><img loading="lazy" src="${url}" alt="${escape(caption)}"></a>` : escape(step.evidenceNote)}
    </article>`;
  });
  return `<details class="timeline"><summary>探索过程与截图（${steps.length} 步）</summary>${entries.join('')}</details>`;
}

function explorationPage(run, evidenceUrl) {
  const ex = run.exploration;
  const groups = { overview: [], passed: [], suspected: [], errors: [] };
  const stepsById = new Map(ex.steps.map(step => [step.id, step]));
  const first = ex.steps.find(step => evidenceUrl(step.screenshot));
  const scene = first && findingScreenshots([first.id], stepsById)[0];
  const limits = [...ex.uncovered, ...ex.questions];
  const description = `${ex.level ? `<p class="exploration-level">${escape(levelSummary(run))}</p>` : ''}
    <p class="muted">疑似问题需复核，页面运行错误单列在异常问题中。${ex.reviewRevision ? '本报告按最新人工判定分类，原判和复核记录保留在对应条目下。' : ''}</p>
    <p>${moduleSummary(ex) || escape(run.error || ex.message)}</p>
    ${limits.length ? `<h4>未覆盖与待补充</h4><ul>${listItems(limits)}</ul>` : ''}`;
  groups.overview.push(overview(run, description + insights(run), scene, evidenceUrl));
  if (ex.checklist) {
    const [totals, ...evidence] = explorationEvidenceLines(run);
    const progress = totals ? `<div class="rule-evidence"><strong>${escape(totals)}</strong>${evidence.length ? `<ul>${listItems(evidence)}</ul>` : ''}</div>` : '';
    const rows = ex.checklist.map(rule => {
      const fields = ruleDetails(rule, run.id, ex.explanations);
      const explanation = rule.evidence?.runId === run.id && ex.explanations?.[rule.recordedAt];
      return `<details><summary><strong>${escape(moduleLabel(rule))}${escape(rule.id)} · ${escape(explanation?.title || rule.title)}</strong><span>${escape(ruleStatusText(rule, run.id))}</span></summary>
        <dl>${fields.map(({ label, value }) => `<dt>${label}</dt><dd>${escape(value)}</dd>`).join('')}</dl></details>`;
    });
    groups.overview.push(card('业务规则验证清单', `<div class="rule-checklist"><p>${escape(checklistSummary(run))}</p>${progress}${rows.join('')}</div>`));
  }
  for (const item of ex.findings) {
    const group = { passed: 'passed', suspected: 'suspected', observation: 'overview' }[item.kind] ?? 'overview';
    const explanation = ex.explanations?.[item.recordedAt];
    const original = `${item.condition ? `<p>测试条件 · ${escape(item.condition)}</p>` : ''}
      <p>实际：${escape(item.actual)}</p><p>期望：${escape(item.expected || '尚无明确依据')}</p><p>依据：${escape(item.basis || '待补充')}</p>
      <ol>${listItems(item.reproduction)}</ol>`;
    const body = explanation
      ? '<p>' + explanationText(explanation) + '</p><details><summary>查看原始记录和复现步骤</summary>' + original + '</details>'
      : original;
    const reviews = (item.reviewHistory ?? []).map(review =>
      '<p><strong>' + escape(reviewText(review)) + '</strong> · ' + escape(review.at) + '</p>').join('');
    const content = `${reviews}${body}<p>证据步骤：${escape(item.evidence.join('、'))}</p>
      ${gallery(findingScreenshots(item.evidence, stepsById), evidenceUrl)}`;
    groups[group].push(card(moduleLabel(item) + (item.ruleId ? item.ruleId + ' · ' : '') + (explanation?.title || item.title), content,
      item.manualReview ? '人工通过' : findingLabels[item.kind], item.kind === 'suspected' ? 'pending' : item.kind));
  }
  function addError(title, message, stepId) {
    const step = stepsById.get(stepId);
    const images = step ? findingScreenshots([step.id], stepsById) : [{
      caption: scene ? `本轮现场参考 · ${scene.caption}（异常日志未记录发生步骤）` : '异常现场',
      file: scene?.file, missing: '此条异常未记录关联的截图步骤'
    }];
    if (step && !evidenceUrl(step.screenshot)) {
      const previous = ex.steps.findLast(other => other.id < step.id && evidenceUrl(other.screenshot));
      if (previous) images.push({ caption: `异常前最近一次截图 · 第 ${previous.id} 步 · ${previous.reason}`, file: previous.screenshot });
    }
    groups.errors.push(card(moduleLabel(step) + title, `<pre>${escape(message)}</pre>${gallery(images, evidenceUrl)}`));
  }
  for (const step of ex.steps) {
    if (step.error) addError(`第 ${step.id} 步未完成 · ${step.reason}`, step.error, step.id);
  }
  (ex.browserErrors ?? []).forEach((message, index) => addError('页面运行错误', message, ex.browserErrorSteps?.[index]));
  if (run.error && !ex.steps.some(step => step.error === run.error)) addError('探索运行中断', run.error, ex.steps.at(-1)?.id);
  if (ex.steps.length) groups.overview.push(timeline(ex.steps, evidenceUrl));
  return groupedPage('探索测试报告', groups);
}

export function addReportPage(zip, run, { reviewed = false } = {}) {
  const evidenceUrl = file => file && zip.getEntry('evidence/' + file) ? 'evidence/' + encodeURIComponent(file) : '';
  const exploration = run.executionMode === 'exploration';
  const html = Buffer.from(exploration ? explorationPage(run, evidenceUrl) : comparisonPage(run, evidenceUrl, reviewed));
  zip.addFile(reportEntry, html);
  zip.addFile(exploration ? 'index.html' : reviewed ? 'manual-review.html' : 'comparison.html', html);
  zip.addFile(reportStylesheet, Buffer.from(styles));
}
