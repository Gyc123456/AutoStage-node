import { createHash } from 'node:crypto';

// Providers that omit usage still need a visible, explicitly approximate total.
function estimate(text) {
  const ascii = text.match(/[\x00-\x7f]/g)?.length ?? 0;
  return Math.ceil(ascii / 3 + (text.length - ascii));
}

export class BudgetReached extends Error {}

export function tokenMeter(limit, earlier) {
  const usage = { total: earlier?.total ?? 0, calls: earlier?.calls ?? 0, estimated: earlier?.estimated ?? false, limit };
  return {
    usage,
    allowance(messages, requested) {
      if (!limit) return requested;
      const remaining = limit - usage.total - estimate(JSON.stringify(messages));
      if (remaining < 1) throw new BudgetReached('剩余 Token 预算不足以发送下一次请求');
      return Math.min(requested ?? remaining, remaining);
    },
    record(messages, text) {
      let payload;
      try { payload = JSON.parse(text); } catch { /* The decoder handles malformed responses. */ }
      const reported = payload?.usage;
      const tokens = reported?.total_tokens ?? (reported?.prompt_tokens + reported?.completion_tokens);
      usage.calls++;
      if (Number.isSafeInteger(tokens) && tokens > 0) usage.total += tokens;
      else {
        usage.estimated = true;
        usage.total += estimate(JSON.stringify(messages)) + estimate(JSON.stringify(payload?.choices ?? text));
      }
    }
  };
}

export function updateBudget(ex, remainingMs) {
  const { usage, durationMinutes } = ex;
  const left = usage.limit && usage.limit - usage.total;
  const warnings = [];
  if (remainingMs <= durationMinutes * 12000) warnings.push('本轮时间剩余 ' + Math.max(0, Math.ceil(remainingMs / 60000)) + ' 分钟');
  if (usage.limit && left <= usage.limit * 0.2) warnings.push('Token 预算剩余 ' + Math.max(0, left));
  ex.budgetWarning = warnings.length ? warnings.join('，') + '，请优先整理已有证据。' : '';
  if (remainingMs <= 0) throw new BudgetReached('已到本轮时间上限');
  if (usage.limit && left <= 0) throw new BudgetReached('已达到本轮 Token 预算');
}

// Count distinct states, not successful calls. Returning to A after A → B is
// not progress, but recording new evidence on an already visited page can be.
export function progressTracker(initial) {
  const seen = new Set();
  let idle = 0;
  function first(value) {
    const key = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  function page(snapshot) {
    const { url, text, controls, title } = snapshot;
    return first([url?.split('?')[0], title, text?.replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, '时间'), controls]);
  }
  page(initial);
  return (step, finding) => {
    let changed = false;
    if (step.snapshot && !step.error) changed = page(step.snapshot);
    if (finding) changed = first(['record', finding.ruleId ?? finding.title, finding.kind, !!finding.retestOf]);
    if (!step.error && ['search_files', 'read_file'].includes(step.tool)) changed = first([step.tool, step.result]);
    idle = changed ? 0 : idle + 1;
    return idle;
  };
}
