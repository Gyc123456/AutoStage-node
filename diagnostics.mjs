// Only persist the request envelope. The query, payload, headers, console text
// and browser error strings may contain credentials or customer data.
const hints = {
  policy: '工作台拦截了跨源请求，请核对站点与接口的协议、域名和端口。',
  auth: '登录可能失效，请在独立窗口检查登录状态。',
  access: '服务器拒绝访问，请检查测试账号的权限。',
  server: '服务端返回错误，请核对接口服务及相应时间的服务日志。',
  client: '请核对接口地址、参数和请求方法。',
  timeout: '请求超时，请检查服务响应和网络连通性。',
  connection: '浏览器未取得响应，请检查网络、证书或跨域策略。',
  cancelled: '请求被取消，可能与页面切换或重复查询有关。',
  console: '页面控制台报告错误，请结合当前步骤和相关请求排查。',
  script: '页面脚本抛出异常，请检查页面渲染和交互。'
};

export function safeAddress(value) {
  try {
    const { origin, pathname } = new URL(value);
    if (!/^https?:\/\//.test(origin)) return '';
    let hideNext = false;
    const parts = pathname.split('/').map(segment => {
      const hidden = hideNext || !/^[a-z0-9_.-]{0,32}$/i.test(segment) || /\d{5}|[a-f\d]{16}/i.test(segment);
      hideNext = /token|secret|password|session|ticket|authcode|apikey|signature|bearer/i.test(segment);
      return hidden ? '…' : segment;
    });
    return (origin + parts.join('/')).slice(0, 240);
  } catch { return ''; }
}

function classify(status) {
  if (status === 401) return 'auth';
  if (status === 403) return 'access';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'server';
  if (status >= 400) return 'client';
}

// Keep failures in preference to normal requests, with a hard per-run bound.
export function mergeDiagnostics(target, source) {
  if (!source) return;
  target.requests += source.requests;
  target.issues += source.issues;
  for (const item of source.events) {
    const old = target.events.find(row => row.address === item.address && row.method === item.method
      && row.kind === item.kind && row.status === item.status && row.step === item.step && row.caseNo === item.caseNo);
    if (old) {
      old.count += item.count;
      old.ms = Math.max(old.ms, item.ms);
      continue;
    }
    if (target.events.length >= 60) {
      const index = target.events.findIndex(entry => !entry.kind);
      if (index < 0 && !item.kind) continue;
      target.events.splice(Math.max(0, index), 1);
    }
    target.events.push({ ...item });
  }
}

export const emptyDiagnostics = () => ({ requests: 0, issues: 0, events: [] });

export function observeNetwork(page, caseNo) {
  const data = emptyDiagnostics();
  const started = new WeakMap();
  const blocked = new WeakSet();
  let step = 1;
  function add(method, url, status, kind, start = { at: Date.now(), step }) {
    const address = safeAddress(url);
    if (!address) return;
    const event = { method, address, status, kind, hint: hints[kind], step: start.step, caseNo,
      ms: Date.now() - start.at, count: 1 };
    mergeDiagnostics(data, { requests: ['console', 'script'].includes(kind) ? 0 : 1,
      issues: kind ? 1 : 0, events: [event] });
  }
  const listeners = {
    request(req) { started.set(req, { at: Date.now(), step }); },
    response(res) {
      const req = res.request();
      if (res.status() < 400 && !['fetch', 'xhr', 'document'].includes(req.resourceType())) return;
      add(req.method(), res.url(), res.status(), classify(res.status()), started.get(req));
    },
    requestfailed(req) {
      if (blocked.has(req)) return;
      const message = req.failure()?.errorText ?? '';
      const reason = /timed?[\s_-]?out/i.test(message) ? 'timeout' : /abort|cancel/i.test(message) ? 'cancelled' : 'connection';
      add(req.method(), req.url(), undefined, reason, started.get(req));
    },
    console(msg) { if (msg.type() === 'error') add('Console', page.url(), undefined, 'console'); },
    pageerror() { add('JS', page.url(), undefined, 'script'); }
  };
  for (const [name, fn] of Object.entries(listeners)) page.on(name, fn);
  return {
    data,
    step(number) { step = number; },
    block(req) {
      blocked.add(req);
      add(req.method(), req.url(), undefined, 'policy', started.get(req));
    },
    // Explicit API assertions may intentionally expect a 4xx response.
    api(method, url, status, expected, at, timedOut = false) {
      const kind = status ? (status === expected ? undefined : classify(status)) : timedOut ? 'timeout' : 'connection';
      add(method, url, status, kind, { at, step });
    },
    close() { for (const [name, fn] of Object.entries(listeners)) page.off?.(name, fn); }
  };
}
