import { readFile } from 'node:fs/promises';
import { atomicWrite } from '../atomic-write.mjs';
import AdmZip from 'adm-zip';
import { addReportPage, reportEntry, reportStylesheet } from '../report-html.mjs';
import { applyFindingReviews } from './finding-reviews.mjs';

const queues = new Map();
export async function readReviews(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export function applyReviews(run, reviews) {
  if (run.executionMode === 'exploration' && run.state === 'complete') return applyFindingReviews(run, reviews);
  const results = run.results?.map((item, index) => {
    const history = reviews[index] ?? [];
    const review = history.at(-1);
    return review ? { ...item, automaticStatus: item.status, status: review.status,
      manualReview: review, reviewHistory: history } : item;
  });
  return results ? { ...run, results, counts: Object.fromEntries(['passed', 'failed', 'pending', 'blocked']
    .map(status => [status, results.filter(item => item.status === status).length])) } : run;
}

export async function appendReview(path, index, input) {
  if (!Number.isInteger(index) || index < 0 || !['passed', 'failed'].includes(input?.status)
    || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.trim().length > 2000) {
    throw new Error('请选择通过或失败，并填写 1 至 2000 字的判定原因。');
  }
  return appendDecision(path, index, input.status, input.reason.trim());
}

export async function reviewFinding(path, run, input) {
  const { findingIndex, status, revision, reason = '' } = input;
  const item = run.exploration?.findings?.[findingIndex];
  if (run.executionMode !== 'exploration' || run.state !== 'complete' || !Number.isInteger(findingIndex)
    || findingIndex < 0 || (item?.automaticKind ?? item?.kind) !== 'suspected') {
    throw new Error('仅可复核已完成报告中的疑似问题。');
  }
  if (!['passed', 'restore'].includes(status) || typeof reason !== 'string' || reason.trim().length > 2000
    || !Number.isSafeInteger(revision) || revision < 0) throw new Error('人工判定无效，请刷新报告后重试。');
  return appendDecision(path, 'finding:' + findingIndex, status, reason.trim(), revision);
}

async function appendDecision(path, key, status, reason, revision) {
  const previous = queues.get(path) ?? Promise.resolve();
  const work = previous.catch(() => {}).then(async () => {
    const reviews = await readReviews(path);
    const history = reviews[key] ??= [];
    if (revision !== undefined) {
      if (history.length !== revision) throw new Error('这条记录已被他人复核，请刷新报告后重试。');
      if ((history.at(-1)?.status === 'passed') !== (status === 'restore')) throw new Error('判定状态已变化，请刷新报告。');
    }
    history.push({ status, reason, at: new Date().toISOString() });
    await atomicWrite(path, JSON.stringify(reviews, null, 2));
  });
  queues.set(path, work);
  try { await work; } finally { if (queues.get(path) === work) queues.delete(path); }
}

export function reviewedArchive(bytes, run) {
  const hasReviews = run.results?.some(item => item.manualReview);
  const zip = new AdmZip(bytes);
  if (run.executionMode === 'exploration' && run.exploration?.reviewRevision) {
    const original = zip.getEntry(reportEntry) ?? zip.getEntry('index.html');
    if (original) zip.addFile('原始探索报告.html', original.getData());
    addReportPage(zip, run);
    zip.addFile('autostage-summary.json', Buffer.from(JSON.stringify(run, null, 2)));
    return zip.toBuffer();
  }
  // Upgrade the downloaded copy so archived screenshots can use the current layout.
  const supported = run.executionMode === 'exploration' ? Boolean(run.exploration) : Array.isArray(run.results);
  const needsLayout = supported && (!zip.getEntry(reportEntry) || !zip.getEntry(reportStylesheet));
  if (!needsLayout && !hasReviews) return bytes;
  if (needsLayout) addReportPage(zip, run);
  if (needsLayout && run.executionMode === 'exploration') {
    zip.addFile('autostage-summary.json', Buffer.from(JSON.stringify(run, null, 2)));
  }
  if (hasReviews) {
    addReportPage(zip, run, { reviewed: true });
    zip.addFile('autostage-summary.json', Buffer.from(JSON.stringify(run, null, 2)));
    zip.addFile('人工复核说明.txt', Buffer.from('最新人工结论及记录请打开 manual-review.html。index.html 与 comparison.html 保留原始自动执行结果。'));
  }
  return zip.toBuffer();
}
