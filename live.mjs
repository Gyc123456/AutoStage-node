import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

// The key is supplied by the initiating tab and is never put in a run,
// Playwright config, report or URL. Only one run may own a browser at a time.
const sessions = new Map();
export const pauseLimit = 10 * 60 * 1000;
export function watchRun(id, key) {
  if (!key) return;
  let phase = 'starting', label = '正在打开独立测试窗口', waitNext = true, release;
  let frame, sensitive = false, viewed = 0, pausedAt = 0, stopped = false, waited = 0;
  let activity;
  const recent = [];
  const session = {
    key,
    get stopped() { return stopped; },
    update(event) {
      if (stopped) return { stop: true };
      if (event.label) label = event.label;
      if (event.type === 'activity' || event.type === 'arrive') activity = event.activity;
      if (event.type === 'completed' && event.activity) {
        recent.unshift({ ...event.activity, outcome: event.outcome });
        recent.length = Math.min(recent.length, 4);
        activity = undefined;
      }
      if (event.type === 'frame' && !sensitive) frame = event.frame;
      if (event.type === 'closed') {
        frame = undefined;
        activity = undefined;
        phase = 'starting';
        label = '正在切换用例或整理报告';
      }
      if (event.type === 'arrive' || event.type === 'wait') {
        sensitive = event.sensitive;
        if (sensitive) frame = undefined;
        if (event.type === 'arrive') {
          phase = waitNext || sensitive ? 'paused' : 'running';
          pausedAt = Date.now();
          waitNext = false;
        }
        if (phase === 'paused' && waited + Date.now() - pausedAt > pauseLimit) {
          stopped = true;
          return { stop: true, expired: true };
        }
        if (phase === 'paused' && release) {
          if (!sensitive) {
            waited += Date.now() - pausedAt;
            waitNext = release === 'step';
            phase = 'running';
          }
          release = undefined;
        }
      }
      return { wait: phase === 'paused', frame: Date.now() - viewed < 3500 && !sensitive };
    },
    control(action) {
      if (action === 'stop' && phase === 'paused') { stopped = true; frame = undefined; }
      else if (action === 'pause' && phase === 'running') waitNext = true;
      else if (['resume', 'step'].includes(action) && phase === 'paused') release = action;
      else if (action !== 'status') throw new Error('当前状态已变化，请稍后再试。');
      viewed = Date.now();
      return { phase: stopped ? 'stopping' : phase === 'running' && waitNext ? 'pausing' : phase,
        activity: sensitive ? undefined : activity, recent: sensitive ? [] : [...recent],
        label, sensitive, frame: sensitive ? undefined : frame,
        secondsLeft: Math.max(0, Math.ceil((pauseLimit - waited - (phase === 'paused' ? Date.now() - pausedAt : 0)) / 1000)) };
    },
    close() { stopped = true; frame = undefined; sessions.delete(id); }
  };
  sessions.set(id, session);
  return session;
}

export function controlRun(id, key, action) {
  const session = sessions.get(id);
  if (!session || session.key !== key) return null;
  return session.control(action);
}

// Playwright workers do not share the Node process. Only the current worker
// can send progress and temporary frames to the loopback bridge.
export async function withWorkerWatch(session, env, work) {
  delete env.AUTOSTAGE_WATCH_PORT;
  delete env.AUTOSTAGE_WATCH_TICKET;
  if (!session) return work();
  const secret = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' || req.headers.origin || req.headers.authorization !== 'Bearer ' + secret) {
      return res.writeHead(403).end();
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 2_000_000) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const result = session.update(JSON.parse(Buffer.concat(chunks)));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  env.AUTOSTAGE_WATCH_TICKET = secret;
  env.AUTOSTAGE_WATCH_PORT = String(server.address().port);
  try { return await work(); }
  finally { server.close(); server.closeAllConnections(); }
}
