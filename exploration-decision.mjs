import { aiRequestTimeoutMs, requestAI } from './ai.mjs';
import { AIResponseError } from './ai-response.mjs';

const initialTokens = 8192;
const maximumTokens = 32768;
const conciseRetry = '\n上次回复因长度限制被截断，任何其中的操作都尚未执行。请重新给出一个完整的下一步决策 JSON，只包含当前工具需要的字段。reason 尽量不超过100字，不输出分析过程、完整用例或长篇报告。';

// Retry the decision, never the browser action. Keep the larger allowance for
// subsequent decisions in this run so reasoning-heavy models do not hit it again.
export async function requestExplorationDecision(input, {
  ask = requestAI, signal, deadline, budget = {}, onRetry = async () => {}, now = Date.now
}) {
  budget.maxTokens ??= initialTokens;
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('本轮探索时间已用完，已保留之前的操作与证据。');
    try {
      return await ask(input.sources, input.manual, input.config, input.snapshot,
        input.instruction + (attempt ? conciseRetry : ''), input.schema, Infinity, () => {},
        { timeoutMs: Math.min(aiRequestTimeoutMs, remaining), maxTokens: budget.maxTokens, signal, meter: budget.meter });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AIResponseError) || error.kind !== 'length') throw error;
      if (attempt === 2) throw new Error('AI 连续 3 次输出被截断，自动重试仍未得到完整决策；已保留之前的操作和截图，请检查模型输出限制后继续探索。');
      if (deadline - now() <= 0) throw new Error('AI 输出截断后，本轮探索时间已用完；已保留之前的操作与证据。');
      const previousTokens = budget.maxTokens;
      budget.maxTokens = Math.min(maximumTokens, previousTokens * 2);
      await onRetry({ attempt: attempt + 1, previousTokens, maxTokens: budget.maxTokens });
    }
  }
}
