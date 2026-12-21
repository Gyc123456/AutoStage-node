import { randomUUID } from 'node:crypto';

const jobs = new Map();
const lifetime = 2 * 60 * 60 * 1000;

export function generationJob(id) {
  const job = jobs.get(id);
  if (!job || job.expires < Date.now()) throw new Error('生成任务已过期，请重新提交。');
  return job;
}

export function startGeneration(work) {
  for (const [id, job] of jobs) if (job.expires < Date.now()) jobs.delete(id);
  if ([...jobs.values()].filter(job => job.state === 'running').length >= 2) {
    throw new Error('已有生成任务进行中，请等待完成后再提交。');
  }
  if (jobs.size >= 25) {
    const finished = [...jobs].find(([, job]) => job.state !== 'running');
    if (finished) jobs.delete(finished[0]);
  }
  const job = { id: randomUUID(), state: 'running', message: '准备分批处理…', progress: { stage: 'read', percent: 0 }, startedAt: Date.now(), expires: Date.now() + lifetime };
  jobs.set(job.id, job);
  void Promise.resolve().then(() => work((message, progress) => {
    if (job.state !== 'running') return;
    job.message = message;
    if (progress) job.progress = { ...progress, percent: Math.max(job.progress.percent ?? 0, Math.min(99, progress.percent ?? 0)) };
    job.expires = Date.now() + lifetime;
  })).then(result => {
    job.result = result;
    job.durationMs = Date.now() - job.startedAt;
    job.state = 'complete';
    job.message = '全部批次已完成';
    job.progress = { ...job.progress, stage: 'complete', percent: 100, active: [] };
    job.expires = Date.now() + lifetime;
  }).catch(error => {
    job.state = 'error';
    job.error = error.message;
    job.expires = Date.now() + lifetime;
  });
  return { id: job.id, state: job.state };
}
