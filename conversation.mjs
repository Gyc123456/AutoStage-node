import { z } from 'zod';
import { parseConversationFile } from './conversation-cache.mjs';
import { prepareTurn } from './conversation-store.mjs';
import { getRun } from './runner/jobs.mjs';
import { startExploration } from './exploration.mjs';
import { explorationLevels } from './shared/exploration-levels.mjs';

const messageSchema = z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(12500) }).strict();
const inputSchema = z.object({
  url: z.string().url().max(2000), messages: z.array(messageSchema).max(40),
  explorationLevel: z.enum(Object.keys(explorationLevels)).default('standard'),
  previousRunId: z.string().uuid().optional(),
  tabRequest: z.object({ appOrigin: z.string().url().max(300), nonce: z.string().uuid() }).strict().optional(),
  conversationId: z.string().uuid().optional()
});
export const conversationAnswerSchema = z.object({
  reply: z.string().trim().min(1).max(4000),
  questions: z.array(z.string().trim().min(1).max(1000)).max(5),
  requirements: z.string().trim().max(120000)
}).strict();
export function conversationInput(payload) {
  if (payload?.login !== undefined) throw new Error('对话测试已取消站点登录，请刷新工作台后重新发送。');
  if (payload?.explorationLevel === 'enhanced') throw new Error('该探索类型已停用，请刷新工作台，选择「探索测试」或「深度探索」。');
  const input = inputSchema.parse(payload);
  const files = payload.files ?? [];
  if (!Array.isArray(files) || files.length > 10) throw new Error('每个对话最多可上传 10 份文件，请新建对话继续。');
  if (files.reduce((sum, file) => sum + (typeof file?.data === 'string' ? Buffer.byteLength(file.data, 'base64') : 0), 0) > 8 * 1024 * 1024) throw new Error('对话附件总大小不能超过 8 MB。');
  let reusedFiles = 0;
  const parsed = files.map(file => parseConversationFile(file, input.conversationId, () => { reusedFiles++; }));
  const sources = parsed.map(file => file.source);
  if (sources.some(source => source.kind !== 'requirements')) throw new Error('请上传需求或实现说明文件。');
  if (sources.reduce((sum, source) => sum + source.content.length, 0) > 2000000) throw new Error('附件提取文本合计超过 200 万字符，请仅保留本次测试相关资料。');
  if (!input.messages.length && sources.length) input.messages.push({ role: 'user', content: '请根据当前上传的文件理解测试需求并执行测试。' });
  const url = new URL(input.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入有效的 HTTP 或 HTTPS 测试网址。');
  if (input.messages.at(-1)?.role !== 'user') throw new Error('请描述测试目标或上传需求文件。');
  if (input.messages.reduce((size, message) => size + message.content.length, 0) > 48000) throw new Error('对话内容过长，请新建对话。');
  if (payload.ai?.mode !== 'live') throw new Error('请先在 AI 配置中连接接口，再开始对话测试。');
  const attachments = sources.map((source, index) => {
    const messageIndex = files[index].messageIndex ?? input.messages.length - 1;
    if (!Number.isInteger(messageIndex) || input.messages[messageIndex]?.role !== 'user') throw new Error('附件对应的消息无效。');
    return { name: source.name, messageIndex, sha256: parsed[index].sha256, size: Buffer.byteLength(files[index].data, 'base64') };
  });
  if (attachments.filter(file => file.messageIndex === input.messages.length - 1).length > 5) throw new Error('每条消息最多上传 5 份文件。');
  return { ...input, reusedFiles, sources, attachments };
}

export async function testConversation(input, config, client, login) {
  if (input.conversationId) input = await prepareTurn(input, client);
  let previous;
  if (input.previousRunId) {
    const run = await getRun(input.previousRunId);
    if (run.testMode !== 'conversation' || run.conversation?.targetURL !== input.url || run.state === 'running'
      || (run.conversation.id && run.conversation.id !== input.conversationId)) {
      throw new Error('补测记录与当前目标不一致，或上次测试尚未完成。');
    }
    previous = run.exploration ? { runId: run.id, level: run.exploration.level, checklist: run.exploration.checklist, summary: run.exploration.summary, findings: run.exploration.findings,
      uncovered: run.exploration.uncovered, questions: run.exploration.questions } : { title: run.title,
      results: run.results?.slice(0, 30).map(item => ({ title: item.title, status: item.status, reason: item.reason?.slice(0, 500) })) };
  }
  const profile = explorationLevels[input.explorationLevel];
  const reply = (input.missing?.length ? `有 ${input.missing.length} 份历史附件在当前浏览器中不可用。` : '')
    + (input.reusedFiles ? `已复用 ${input.reusedFiles} 份附件的解析结果。` : '')
    + `已启动${profile.label}，本轮最多 ${profile.maxDecisions} 次决策。可在报告里查看进度和截图。`;
  const sources = input.sources.map((source, index) => ({ ...source,
    content: `附件来源：第 ${input.attachments[index].messageIndex + 1} 条消息，${source.name}\n${source.content}` }));
  const run = await startExploration({ ...input, sources, reply }, config, previous, login);
  return { reply, questions: [], run, warnings: [] };
}
