import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { mapResults, reportSpecs } from './report-results.mjs';
import { addReportPage } from '../report-html.mjs';
import { labelLegacyObservations } from './legacy-observations.mjs';
import { applyReviews, appendReview, readReviews, reviewFinding } from './manual-review.mjs';
import { atomicWrite } from '../atomic-write.mjs';
import { withLoginEnvironment } from '../browser-login.mjs';
import { browserOptions } from '../browser-options.mjs';
import { emptyDiagnostics, mergeDiagnostics } from '../diagnostics.mjs';
import { watchRun, withWorkerWatch, pauseLimit } from '../live.mjs';
import { auditPlan } from '../audit.mjs';
import { annotateExploration } from '../exploration-modules.mjs';

const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
const evidence = await readFile(new URL('./evidence.ts', import.meta.url), 'utf8');
const runtime = evidence + '\n' + await readFile(new URL('./observation-context.ts', import.meta.url), 'utf8') + '\n' + await readFile(new URL('./locators.ts', import.meta.url), 'utf8') + '\n' + await readFile(new URL('./template.ts', import.meta.url), 'utf8');
const assertionReporter = await readFile(new URL('./assertion-reporter.mjs', import.meta.url), 'utf8');
const reviewedHooks = evidence + '\n' + await readFile(new URL('./reviewed-hooks.ts', import.meta.url), 'utf8');
export const storage = resolve(process.env.AUTOSTAGE_STORAGE ?? fileURLToPath(new URL('../../.autostage/', import.meta.url)));
await mkdir(storage, { recursive: true });
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let activeRunId = null;
const liveStops = new Map();

export function stopExploration(id) {
  const stop = liveStops.get(id);
  if (!stop) throw new Error('该探索任务已结束或不在当前服务中。');
  stop();
  return { stopping: true };
}

// Exploratory runs share the execution lock and archive with document tests.
export async function startExplorationRecord(metadata, work) {
  if (activeRunId) throw new Error('当前有测试运行中，请稍后重试。');
  const run = { ...metadata, id: randomUUID(), createdAt: new Date().toISOString(), state: 'running', evidenceVersion: 2,
    testMode: 'conversation', executionMode: 'exploration' };
  activeRunId = run.id;
  const controller = new AbortController();
  liveStops.set(run.id, () => controller.abort());
  try {
    await mkdir(runPath(run.id, 'evidence'), { recursive: true });
    await save(run);
  } catch (error) { activeRunId = null; liveStops.delete(run.id); throw error; }
  const initial = structuredClone(run);
  void (async () => {
    try { await work(run, () => save(run), controller.signal); }
    catch (error) { run.state = 'error'; run.error = error.message; }
    finally {
      if (run.state === 'running') run.state = 'complete';
      try { await save(run); } catch (error) { console.error('无法保存探索结果', error.code); }
      liveStops.delete(run.id); activeRunId = null;
    }
  })();
  return initial;
}

export function runPath(id, name) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('记录编号无效。');
  return join(storage, id, name);
}

export function isRunActive(id) {
  return activeRunId === id.toLowerCase();
}

async function save(run) {
  const path = runPath(run.id, 'run.json');
  await atomicWrite(path, JSON.stringify(run, null, 2));
}

export async function getRun(id) {
  let value = JSON.parse(await readFile(runPath(id, 'run.json'), 'utf8'));
  // A follow-up can start as soon as a client sees a terminal state. Only
  // publish it once the final write has returned and the runner is available.
  if (isRunActive(id)) value.state = 'running';
  else if (value.state === 'running') {
    // A read begun before the final atomic save can finish after activeRunId clears.
    value = JSON.parse(await readFile(runPath(id, 'run.json'), 'utf8'));
    if (value.state === 'running') {
      value.state = 'error';
      value.error = '上次运行已中断。';
    }
  }
  if (value.results?.some(item => item.observations?.some(record => !record.target && ['text', 'value'].includes(record.label)))) {
    const script = await readFile(runPath(id, 'generated.spec.ts'), 'utf8').catch(() => '');
    Object.assign(value, labelLegacyObservations(value, script));
  }
  return applyReviews(annotateExploration(value), await readReviews(runPath(id, 'manual-reviews.json')));
}

export async function reviewRun(id, index, input) {
  const run = await getRun(id);
  if (run.state !== 'complete') throw new Error('仅可对已完成的测试报告进行人工判定。');
  const path = runPath(run.id, 'manual-reviews.json');
  if (input.findingIndex !== undefined) {
    if (index !== undefined) throw new Error('每次只能复核一条记录。');
    await reviewFinding(path, run, input);
  } else {
    if (!Number.isInteger(index) || index < 0 || !run.results?.[index]) throw new Error('用例编号无效。');
    await appendReview(path, index, input);
  }
  return getRun(id);
}

export async function listRunRecords(project) {
  const items = (await readdir(storage)).filter(name => idPattern.test(name));
  const runs = await Promise.all(items.map(async id => {
    const run = await getRun(id).catch(() => null);
    if (!run) return null;
    const { title, state, createdAt, counts, baseURL, testMode, exploration } = run;
    const summary = { id, title, state, createdAt, counts, baseURL, watched: run.watched, testMode: testMode ?? 'document',
      explorationLevel: exploration?.level, evidenceLevel: exploration?.evidenceLevel };
    if (exploration?.reviewRevision) summary.reviewRevision = exploration.reviewRevision;
    return project ? project(summary, run) : summary;
  }));
  return runs.filter(Boolean).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

export async function history() {
  return (await listRunRecords()).slice(0, 30);
}

export function compile(plan) {
  return runtime + '\n\ndefineCases(' + JSON.stringify(plan.cases.map(({ module, title, blocked, steps }) =>
    ({ module, title, blocked, steps })), null, 2) + ');\n';
}

function execute(configPath, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'test', '--config', configPath], {
      env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => { output = (output + chunk.toString()).slice(-6000); });
    }
    child.once('error', reject);
    child.once('close', code => resolve({ code, output }));
  });
}

export async function startRun(plan, baseURL, baselines = {}, script, metadata = {}) {
  if (activeRunId) throw new Error('当前有测试运行中，请稍后重试。');
  if (script !== undefined && script !== null && (typeof script !== 'object' || typeof script.name !== 'string'
    || !/\.(ts|js|mjs)$/.test(script.name) || typeof script.content !== 'string' || !script.content.trim()
    || Buffer.byteLength(script.content, 'utf8') > 4 * 1024 * 1024)) throw new Error('请提交 4 MB 以内的单文件 Playwright 脚本。');
  if (!script && metadata.testMode !== 'conversation' && plan.cases.every(item => item.blocked)) throw new Error('所有用例均待补充执行信息。');
  const url = new URL(baseURL);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (!metadata.login && metadata.testMode !== 'conversation' && (url.search || url.hash))) {
    throw new Error('请输入有效的测试站点 URL。');
  }
  const run = { id: randomUUID(), title: plan.title, baseURL: url.href, createdAt: new Date().toISOString(), state: 'running', evidenceVersion: 2, scriptSource: script ? script.name : '平台生成脚本', scriptFile: script ? 'reviewed-script.' + script.name.split('.').at(-1) : 'generated.spec.ts' };
  const visualCases = [];
  const watched = Boolean(metadata.watchKey);
  if (watched && (script || !plan.cases.some(item => !item.blocked && item.steps.some(step => step.action !== 'request')))) {
    throw new Error('实时接管仅支持平台生成的页面操作用例。');
  }
  run.watched = watched;
  if (!script) run.review = auditPlan(plan);
  run.testMode = metadata.testMode ?? 'document';
  if (metadata.conversation) run.conversation = metadata.conversation;
  if (!baselines || typeof baselines !== 'object' || Array.isArray(baselines)) throw new Error('截图参数无效。');
  const images = Object.entries(baselines).map(([index, value]) => {
    if (!/^\d+$/.test(index) || !plan.cases[Number(index)] || plan.cases[Number(index)].steps.every(step => step.action === 'request')
      || typeof value !== 'string' || value.length > 1_400_000) throw new Error('请为 UI 用例上传 1 MB 以内的 PNG 期望截图。');
    const image = Buffer.from(value, 'base64');
    if (image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('期望截图必须为 PNG。');
    visualCases.push(Number(index));
    return { index, image };
  });
  activeRunId = run.id;
  try {
    await mkdir(runPath(run.id, '.'));
    // Generated TypeScript and uploaded .js scripts use ESM even in an external archive.
    await writeFile(runPath(run.id, 'package.json'), '{"private":true,"type":"module"}\n');
    await mkdir(runPath(run.id, 'baselines'));
    for (const { index, image } of images) await writeFile(runPath(run.id, 'baselines/case-' + (Number(index) + 1) + '.png'), image);
    if (script) {
      const extension = script.name.split('.').at(-1);
      await writeFile(runPath(run.id, 'reviewed-script.' + extension), script.content);
      await writeFile(runPath(run.id, 'reviewed-hooks.ts'), reviewedHooks);
      await writeFile(runPath(run.id, 'generated.spec.ts'), "import './reviewed-hooks';\nimport './reviewed-script." + extension + "';\n");
    } else await writeFile(runPath(run.id, 'generated.spec.ts'), compile(plan));
    await writeFile(runPath(run.id, 'assertion-reporter.mjs'), assertionReporter);
    await writeFile(runPath(run.id, 'playwright.config.mjs'), 'export default ' + JSON.stringify({
      tsconfig: fileURLToPath(new URL('./tsconfig.json', import.meta.url)),
      testDir: '.', testMatch: 'generated.spec.ts', workers: 1, timeout: 18000,
      globalTimeout: Math.max(180000, plan.cases.length * 20000) + (watched ? pauseLimit : 0),
      expect: { timeout: 4500 },
      metadata: { visualCases },
      snapshotPathTemplate: runPath(run.id, 'baselines/{arg}{ext}'),
      use: { baseURL: url.href, ...browserOptions(!watched), actionTimeout: 6000, navigationTimeout: 10000, serviceWorkers: 'block' },
      reporter: [[runPath(run.id, 'assertion-reporter.mjs')], ['json', { outputFile: runPath(run.id, 'playwright-results.json') }],
        ['html', { open: 'never', outputFolder: runPath(run.id, 'html') }]],
      outputDir: runPath(run.id, 'artifacts')
    }) + ';\n');
    await save(run);
  } catch (error) {
    activeRunId = null;
    throw error;
  }
  const watch = watchRun(run.id, metadata.watchKey);
  void (async () => {
    try {
      const execution = await withLoginEnvironment(metadata.login, env => {
        env.AUTOSTAGE_RUN_HOOK = new URL('../run-page.mjs', import.meta.url).href;
        return withWorkerWatch(watch, env, () => execute(runPath(run.id, 'playwright.config.mjs'), env));
      });
      const report = await readFile(runPath(run.id, 'playwright-results.json'), 'utf8')
        .then(JSON.parse).catch(() => null);
      if (!report) throw new Error('Playwright 未产生报告。\n' + execution.output);
      if (!(reportSpecs(report).length) || report.errors?.length) throw new Error('脚本未能完成执行。\n' + (report.errors ?? []).map(error => error.message).join('\n') + '\n' + execution.output);
      run.results = mapResults(report, plan, Boolean(script));
      if (watch?.stopped) {
        for (const item of run.results) {
          if (item.status === 'blocked' && !item.reason) item.reason = '接管已结束，未执行该用例。';
        }
      }
      await mkdir(runPath(run.id, 'evidence'));
      const pngs = [];
      const specs = reportSpecs(report);
      run.diagnostics = emptyDiagnostics();
      for (const [index, item] of run.results.entries()) {
        for (const attachment of specs[item.specIndex]?.tests?.[0]?.results?.at(-1)?.attachments ?? []) {
          if (attachment.name === 'autostage-network' && attachment.body) {
            const activity = JSON.parse(Buffer.from(attachment.body, 'base64').toString('utf8'));
            for (const event of activity.events) event.caseNo = index + 1;
            mergeDiagnostics(run.diagnostics, activity);
          }
          if (attachment.contentType === 'image/png') pngs.push({ index, attachment });
        }
        delete item.specIndex;
      }
      for (const [number, { index, attachment }] of pngs.entries()) {
        if (!run.results[index]) continue;
        let image;
        if (attachment.body) image = Buffer.from(attachment.body, 'base64');
        else if (attachment.path) {
          const file = resolve(attachment.path);
          if (!file.startsWith(resolve(runPath(run.id, '.')) + (process.platform === 'win32' ? '\\' : '/'))) continue;
          image = await readFile(file);
        }
        if (!image) continue;
        const name = 'case-' + (index + 1) + '-' + number + '.png';
        await writeFile(runPath(run.id, 'evidence/' + name), image);
        (run.results[index].screenshots ??= []).push({ name: attachment.name, file: name });
      }
      run.counts = Object.fromEntries(['passed', 'failed', 'pending', 'blocked'].map(status =>
        [status, run.results.filter(item => item.status === status).length]));
      const zip = new AdmZip();
      zip.addLocalFolder(runPath(run.id, 'html'));
      zip.addLocalFolder(runPath(run.id, 'evidence'), 'evidence');
      zip.addLocalFile(runPath(run.id, run.scriptFile));
      addReportPage(zip, run);
      zip.addFile('autostage-summary.json', Buffer.from(JSON.stringify({ ...run, state: 'complete' }, null, 2)));
      zip.writeZip(runPath(run.id, 'report.zip'));
      run.state = 'complete';
    } catch (error) {
      run.state = 'error';
      run.error = error.message;
    } finally {
      watch?.close();
      try { await save(run); } catch (error) { console.error('无法保存测试结果', error.code); }
      activeRunId = null;
    }
  })();
  return run;
}
