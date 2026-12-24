import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileLimit, importFiles } from './import-files.mjs';
import { flattenDraft } from './batching.mjs';
import { generateDraft, generatePlan } from './ai.mjs';
import { randomUUID } from 'node:crypto';
import { generationJob, startGeneration } from './generation-jobs.mjs';
import { planSchema } from './plan.mjs';
import { docxMime, draftDocx } from './draft-docx.mjs';
import { capturePage, pageContextSchema } from './page-context.mjs';
import { compile, getRun, runPath, startRun, reviewRun, stopExploration } from './runner/jobs.mjs';
import { reviewedArchive } from './runner/manual-review.mjs';
import { conversationInput, testConversation } from './conversation.mjs';
import { changeConversation, deleteRun, getConversation, workspace } from './conversation-store.mjs';
import { localHosts, requestOrigin } from './network-access.mjs';
import { controlRun } from './live.mjs';
import { auditPlan, auditDraft, regressionDraft } from './audit.mjs';
import { reviewRequirements, reviewSections, supplementDraft } from './draft-review.mjs';
import { openLogin, confirmLogin, discardLogin, loginStatus, loginFor } from './browser-login.mjs';

const port = Number(process.env.AUTOSTAGE_PORT ?? 4173);
const bindHost = process.env.AUTOSTAGE_HOST ?? '0.0.0.0';
const drafts = new Map();
function saveDraft(draft, demo = false) {
  for (const [id, value] of drafts) if (value.expires < Date.now()) drafts.delete(id);
  if (drafts.size >= 40) drafts.delete(drafts.keys().next().value);
  const id = randomUUID(), cases = flattenDraft(draft);
  drafts.set(id, { expires: Date.now() + 2 * 60 * 60 * 1000, demo, draft, cases });
  return { id, title: draft.root_title, total: cases.length, review: auditDraft(cases) };
}
const demoPage = '<!doctype html><meta charset="utf-8"><title>AutoStage 演示表单</title>'
  + '<meta name="viewport" content="width=device-width,initial-scale=1">'
  + `<style>
    html{background:#f1f5fc;padding:8vh 16px;color:#1d3151;font:16px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
    body{background:white;margin:auto;max-width:480px;padding:clamp(20px,5vw,44px);border:1px solid #e2e9fa;border-radius:16px;box-shadow:0 12px 35px #1f4d9d0a}
    h1{margin:0 0 26px;font-size:26px}label{display:block}
    input,button{width:100%;box-sizing:border-box;font:inherit;padding:10px 14px;margin-top:8px;border:1px solid #cfdaec;border-radius:8px}
    button{cursor:pointer;background:#2463eb;border-color:#2463eb;color:white;margin-top:20px}
    p{margin:26px 0 0;padding:18px;background:#f1f6ff;border-radius:8px}output{float:right;color:#225ee2;font-weight:600}
  </style>`
  + '<h1>结算试算</h1><label>面积 <input id="area" type="number"></label> '
  + '<button id="calculate">计算</button><p>试算金额 <output id="amount"></output></p>'
  + '<script src="/demo/form.js"></script>';
const demoScript = "document.querySelector('#calculate').onclick = async () => { "
  + "const value = document.querySelector('#area').value; "
  + "const response = await fetch('/demo/calculate?area=' + encodeURIComponent(value)); "
  + "const result = await response.json(); document.querySelector('#amount').textContent = result.amount ?? result.code; };";

function json(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('请求格式须为 JSON。');
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2 * Math.ceil(fileLimit / 3) * 4 + 2_000_000) {
      throw new Error('上传内容超过限制。');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

async function handle(request, response) {
  const host = request.headers.host;
  const origin = requestOrigin(host);
  if (!origin) {
    return json(response, 403, { error: '访问地址未被允许，请使用本机或局域网 IP；自定义域名需配置 AUTOSTAGE_ALLOWED_HOSTS。' });
  }
  const url = new URL(request.url, 'http://' + host);
  const path = url.pathname;
  const method = request.method;
  const loginKey = request.headers['x-autostage-login'];
  const watchKey = request.headers['x-autostage-watch'];
  const watchRoute = /^\/api\/runs\/([a-f\d-]{36})\/watch$/.exec(path);
  if ((watchKey !== undefined || watchRoute) && !/^[a-f\d-]{36}$/i.test(watchKey ?? '')) {
    return json(response, 403, { error: '请从发起测试的工作台查看执行画面。' });
  }
  const loginRoute = /^\/api\/test-login\/(open|confirm|status|clear)$/.exec(path);
  if (loginRoute || loginKey !== undefined || watchKey || watchRoute) {
    const address = (request.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!localHosts('').has(address) || request.headers['x-autostage-local-client'] === '0')
      return json(response, 403, { error: '独立登录和实时接管仅允许在运行后端的电脑上使用。' });
  }
  const conversationMatch = /^\/api\/conversations\/([a-f\d-]{36})$/.exec(path);
  const client = request.headers['x-autostage-attachments'];
  if (path.startsWith('/api/') && method === 'POST') {
    if (request.headers.origin && request.headers.origin !== origin) {
      return json(response, 403, { error: '来源无效。' });
    }
    const payload = await readJson(request);
    if (watchRoute) {
      if (!['status', 'pause', 'resume', 'step', 'stop'].includes(payload.action)) throw new Error('无效的执行控制操作。');
      const state = controlRun(watchRoute[1], watchKey, payload.action);
      return state ? json(response, 200, state) : json(response, 403, { error: '实时查看已结束或当前工作台没有接管权限。' });
    }
    if (loginRoute) {
      switch (loginRoute[1]) {
        case 'open': return json(response, 201, await openLogin(payload.url));
        case 'confirm': return json(response, 200, await confirmLogin(loginKey, payload.useCurrent === true));
        case 'status': return json(response, 200, loginStatus(loginKey));
        case 'clear': return json(response, 200, await discardLogin(loginKey));
      }
    }
    if (conversationMatch) return json(response, 200, await changeConversation(conversationMatch[1], payload));
    if (path === '/api/conversation') {
      const input = conversationInput(payload);
      if (input.intent !== 'chat' && watchKey && input.tabRequest) throw new Error('实时接管仅适用于独立测试窗口。');
      input.watchKey = watchKey;
      const login = () => loginFor(loginKey, input.url);
      if (input.tabRequest && input.intent !== 'chat') {
        const address = (request.socket.remoteAddress || '').replace(/^::ffff:/, '');
        if (!localHosts('').has(address) || request.headers['x-autostage-local-client'] === '0') {
          return json(response, 403, { error: '复用 Chrome 标签页需要在运行 AutoStage 后端的电脑上发起测试。' });
        }
        if (input.tabRequest.appOrigin !== (request.headers['x-autostage-ui-origin'] || origin)) {
          return json(response, 403, { error: '请从当前 AutoStage 前端页面发起标签页测试；升级后请重启前端和后端。' });
        }
      }
      return json(response, 202, startGeneration(() => testConversation(input, payload.ai, client, login)));
    }
    const deleteMatch = /^\/api\/runs\/([^/]+)\/delete$/.exec(path);
    if (deleteMatch) {
      if (payload?.confirmed !== true) return json(response, 400, { error: '请先确认删除这条测试记录。' });
      try {
        return json(response, 200, await deleteRun(deleteMatch[1]));
      } catch (error) {
        if (error.code === 'RUN_ACTIVE') return json(response, 409, { error: error.message });
        if (error.code === 'ENOENT') return json(response, 404, { error: '测试记录已不存在，请刷新列表。' });
        if (error.code) return json(response, 500, { error: '删除失败，请检查文件是否被占用或有写入权限。' });
        return json(response, 400, { error: '测试记录无效，无法删除。' });
      }
    }
    const reviewMatch = /^\/api\/runs\/([a-f\d-]+)\/reviews$/.exec(path);
    const stopMatch = /^\/api\/runs\/([a-f\d-]+)\/stop$/.exec(path);
    if (stopMatch) return json(response, 200, stopExploration(stopMatch[1]));
    if (reviewMatch) return json(response, 200, await reviewRun(reviewMatch[1], payload.caseIndex, payload));
    if (path === '/api/page-context') {
      if (typeof payload.url !== 'string' || payload.url.length > 2000) throw new Error('请填写测试网址。');
      return json(response, 200, await capturePage(payload.url, loginFor(loginKey, payload.url)));
    }
    if (path === '/api/draft-review' || path === '/api/draft-supplement') {
      const draft = drafts.get(payload.draftId);
      if (!draft || draft.expires < Date.now() || draft.demo) throw new Error('请先用原始需求生成中文用例。');
      if (path === '/api/draft-supplement') {
        return json(response, 201, saveDraft(supplementDraft(draft.draft, payload.suggestions)));
      }
      const sources = importFiles(payload.files ?? []);
      if (sources.length !== 1 || sources[0].kind !== 'requirements') throw new Error('查漏需要一份原始需求。');
      return json(response, 202, startGeneration(() => reviewRequirements(sources[0], draft.cases, payload.section, payload.ai)));
    }
    if (path === '/api/generate') {
      const draft = drafts.get(payload.draftId);
      if (!draft || draft.expires < Date.now()) throw new Error('请先上传需求并生成中文用例，或重新生成已过期的用例。');
      if (payload.confirmed !== true) throw new Error('请先确认补充后的中文测试用例。');
      const sources = payload.useDraft === true
        ? [{ name: '已确认生成用例.json', kind: 'cases', content: JSON.stringify(draft.draft) }]
        : importFiles(payload.files ?? []);
      if (payload.useDraft === true && payload.files?.length) throw new Error('请只选择生成用例或上传文件中的一种。');
      if (sources.length !== 1 || sources[0].kind !== 'cases') throw new Error('请确认生成用例或上传修改后的测试用例。');
      const manual = typeof payload.manual === 'string' ? payload.manual.trim() : '';
      if (manual.length > 12000) throw new Error('手工输入最多 12,000 字符。');
      if (!sources.length && !manual && !payload.demo) throw new Error('请上传文件或填写测试用例。');
      const pageContext = payload.pageContext ? pageContextSchema.parse(payload.pageContext) : undefined;
      const work = async progress => {
        const plan = await generatePlan(sources, manual, payload.ai, pageContext, draft.demo, progress);
        progress?.('正在校验计划并整理可执行脚本…', { stage: 'finalize', percent: 95 });
        return { plan, review: auditPlan(plan), code: compile(plan), sources: sources.map(({ name, kind }) => ({ name, kind })) };
      };
      return payload.background ? json(response, 202, startGeneration(work)) : json(response, 200, await work());
    }
    const regression = /^\/api\/runs\/([a-f\d-]{36})\/regression$/.exec(path);
    if (regression) {
      const run = await getRun(regression[1]);
      return json(response, 201, { ...saveDraft(regressionDraft(run, payload.ruleId)), baseURL: run.baseURL });
    }
    if (path === '/api/drafts') {
      const sources = importFiles(payload.files ?? []);
      const pageContext = payload.pageContext ? pageContextSchema.parse(payload.pageContext) : undefined;
      if (!payload.demo && (sources.length !== 1 || sources[0].kind !== 'requirements')) {
        throw new Error('首次请上传一份需求说明。');
      }
      const work = async progress => {
        progress?.('已读取需求文件，正在划分需求范围…', { stage: 'read', percent: 5 });
        const draft = await generateDraft(sources, payload.ai, payload.demo === true, progress, pageContext);
        progress?.('正在校验、汇总并保存中文用例…', { stage: 'finalize', percent: 95 });
        return { ...saveDraft(draft, payload.demo === true), sections: payload.demo ? 0 : reviewSections(sources[0]) };
      };
      return payload.background ? json(response, 202, startGeneration(work)) : json(response, 200, await work());
    }
    if (path === '/api/runs') {
      return json(response, 202, await startRun(planSchema.parse(payload.plan), payload.baseURL, payload.baselines, payload.script,
        { login: loginFor(loginKey, payload.baseURL), watchKey }));
    }
    return json(response, 404, { error: '接口不存在。' });
  }
  if (method !== 'GET') return json(response, 405, { error: '请求方法不受支持。' });
  if (path === '/api/status') return json(response, 200, {
    generationMode: 'automatic-batches-v3', scriptBatchSize: 12,
    capabilities: { generateFromDraft: true, evidenceVersion: 2, concurrentPlanBatches: 3, conversationTest: true, conversationAttachments: true, conversationMultiAttachments: true, exploratoryConversation: true, explorationTab: true, explorationLevels: true, conversationHistory: true, adaptiveConversation: true, contextualConversation: true },
    runtimeVersion: '2026-12-23.4', testLogin: true, liveWatch: true, planReview: true
  });
  const draftMatch = /^\/api\/drafts\/([a-f\d-]+)\/(cases|download)$/.exec(path);
  if (draftMatch) {
    const draft = drafts.get(draftMatch[1]);
    if (!draft || draft.expires < Date.now()) throw new Error('用例已过期，请重新生成。');
    if (draftMatch[2] === 'download') {
      const asJson = url.searchParams.get('format') === 'json';
      const data = asJson ? JSON.stringify(draft.draft, null, 2) : draftDocx(draft.draft);
      response.writeHead(200, { 'Content-Type': asJson ? 'application/json; charset=utf-8' : docxMime,
        'Content-Disposition': asJson ? 'attachment; filename="test-cases.json"'
          : 'attachment; filename="test-cases.docx"; filename*=UTF-8\'\'' + encodeURIComponent('中文测试用例.docx'),
        'Cache-Control': 'no-store' });
      return response.end(data);
    }
    const page = Number(url.searchParams.get('page') ?? 1);
    const totalPages = Math.max(1, Math.ceil(draft.cases.length / 20));
    if (!Number.isInteger(page) || page < 1 || page > totalPages) throw new Error('用例页码无效。');
    return json(response, 200, { page, totalPages, total: draft.cases.length,
      cases: draft.cases.slice((page - 1) * 20, page * 20) });
  }
  const generationMatch = /^\/api\/generation-jobs\/([a-f\d-]+)$/.exec(path);
  if (generationMatch) return json(response, 200, generationJob(generationMatch[1]));
  if (path === '/api/workspace') return json(response, 200, await workspace());
  if (path === '/api/conversations') return json(response, 200, (await workspace()).conversations);
  if (conversationMatch) return json(response, 200, await getConversation(conversationMatch[1], client));
  if (path === '/api/runs') return json(response, 200, (await workspace()).runs.slice(0, 30));
  const imageMatch = /^\/api\/runs\/([a-f\d-]+)\/images\/(case-\d+-\d+\.png)$/.exec(path);
  if (imageMatch) {
    const image = await readFile(runPath(imageMatch[1], 'evidence/' + imageMatch[2]));
    response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return response.end(image);
  }
  const match = /^\/api\/runs\/([a-f\d-]+)(?:\/(report|script))?$/.exec(path);
  if (match) {
    const [, id, artifact] = match;
    if (!artifact) return json(response, 200, await getRun(id));
    const report = artifact === 'report';
    const scriptFile = report ? null : (await getRun(id)).scriptFile ?? 'generated.spec.ts';
    const bytes = await readFile(runPath(id, report ? 'report.zip' : scriptFile));
    const data = report ? reviewedArchive(bytes, await getRun(id)) : bytes;
    response.writeHead(200, {
      'Content-Type': report ? 'application/zip' : 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + (report ? 'autostage-report.zip' : 'generated.spec.ts') + '"',
      'Cache-Control': 'no-store'
    });
    return response.end(data);
  }
  if (path === '/demo/calculate') {
    const area = Number(url.searchParams.get('area'));
    return Number.isInteger(area) && area >= 1 && area <= 999999
      ? json(response, 200, { amount: (area * 2).toFixed(2) })
      : json(response, 422, { code: 'AREA_RANGE' });
  }
  if (path === '/demo' || path === '/demo/form.js') {
    response.writeHead(200, { 'Content-Type': path === '/demo' ? 'text/html; charset=utf-8' : 'text/javascript' });
    return response.end(path === '/demo' ? demoPage : demoScript);
  }
  return json(response, 404, { error: '页面不存在。' });
}

function serve(request, response) {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  handle(request, response).catch(error => {
    if (response.headersSent) return response.end();
    if (error.code === 'ENOENT') return json(response, 404, { error: '运行资源不存在。' });
    const message = error.name === 'ZodError' ? '测试计划格式无效。' : error.message;
    json(response, 400, { error: message, diagnostics: error.diagnostics });
  });
}

if (process.argv.includes('--desktop') && process.send) {
  const { startDesktop } = await import('./desktop-server.mjs');
  await startDesktop(serve);
} else {
  createServer(serve).listen(port, bindHost, () => console.log('AutoStage [automatic-batches-v3] http://' + bindHost + ':' + port));
}
