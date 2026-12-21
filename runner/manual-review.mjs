import { readFile } from 'node:fs/promises';
import { atomicWrite } from '../atomic-write.mjs';
import AdmZip from 'adm-zip';
import { addReportPage, reportEntry, reportStylesheet } from '../report-html.mjs';

const queues = new Map();
export async function readReviews(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export function applyReviews(run, reviews) {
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
  const previous = queues.get(path) ?? Promise.resolve();
  const work = previous.catch(() => {}).then(async () => {
    const reviews = await readReviews(path);
    (reviews[index] ??= []).push({ status: input.status, reason: input.reason.trim(), at: new Date().toISOString() });
    await atomicWrite(path, JSON.stringify(reviews, null, 2));
  });
  queues.set(path, work);
  try { await work; } finally { if (queues.get(path) === work) queues.delete(path); }
}

export function reviewedArchive(bytes, run) {
  const hasReviews = run.results?.some(item => item.manualReview);
  const zip = new AdmZip(bytes);
  // Upgrade the downloaded copy so archived screenshots can use the current layout.
  const supported = run.executionMode === 'exploration' ? Boolean(run.exploration) : Array.isArray(run.results);
  const needsLayout = supported && (!zip.getEntry(reportEntry) || !zip.getEntry(reportStylesheet));
  if (!needsLayout && !hasReviews) return bytes;
  if (needsLayout) addReportPage(zip, run);
  if (hasReviews) {
    addReportPage(zip, run, { reviewed: true });
    zip.addFile('autostage-summary.json', Buffer.from(JSON.stringify(run, null, 2)));
    zip.addFile('人工复核说明.txt', Buffer.from('最新人工结论及记录请打开 manual-review.html。index.html 与 comparison.html 保留原始自动执行结果。'));
  }
  return zip.toBuffer();
}
