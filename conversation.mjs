import { z } from 'zod';
import { parseConversationFile } from './conversation-cache.mjs';
import { prepareTurn } from './conversation-store.mjs';
import { discuss, explorationContext, replyToTurn } from './conversation-replies.mjs';
import { understandTurn } from './conversation-routing.mjs';
import { conversationIntent } from './shared/conversation-intent.mjs';
import { ruleIdSchema } from './exploration-checklist.mjs';
import { startExploration } from './exploration.mjs';
import { explorationLevels } from './shared/exploration-levels.mjs';

const messageSchema = z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(12500) }).strict();
const inputSchema = z.object({
  url: z.union([z.string().url().max(2000), z.literal('')]).default(''),
  // The workbench always uses auto. Keep explicit requests from older clients compatible.
  mode: z.enum(['auto', 'chat', 'target', 'deep']).default('auto'),
  focusRunId: z.string().uuid().optional(), ruleId: ruleIdSchema.optional(),
  durationMinutes: z.number().int().min(1).max(240).default(60),
  tokenLimit: z.number().int().min(1000).max(100000000).optional(),
  messages: z.array(messageSchema).max(40),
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
  if (payload?.explorationLevel === 'enhanced') throw new Error('该探索类型已停用，请刷新工作台后描述测试目标。系统会自动判断是否需要探索测试或深度探索。');
  const input = inputSchema.parse(payload);
  const files = payload.files ?? [];
  if (!Array.isArray(files) || files.length > 10) throw new Error('每个对话最多可上传 10 份文件，请新建对话继续。');
  if (files.reduce((sum, file) => sum + (typeof file?.data === 'string' ? Buffer.byteLength(file.data, 'base64') : 0), 0) > 8 * 1024 * 1024) throw new Error('对话附件总大小不能超过 8 MB。');
  let reusedFiles = 0;
  const parsed = files.map(file => parseConversationFile(file, input.conversationId, () => { reusedFiles++; }));
  const sources = parsed.map(file => file.source);
  if (sources.some(source => source.kind !== 'requirements')) throw new Error('请上传需求或实现说明文件。');
  if (sources.reduce((sum, source) => sum + source.content.length, 0) > 2000000) throw new Error('附件提取文本合计超过 200 万字符，请仅保留本次测试相关资料。');
  if (!input.messages.length && sources.length) input.messages.push({ role: 'user',
    content: input.mode === 'chat' ? '请总结这些附件中的需求和待确认事项。' : '请根据当前上传的文件理解测试需求并执行测试。' });
  if (input.messages.at(-1)?.role !== 'user') throw new Error('请描述问题或测试目标。');
  input.intent = conversationIntent(input.messages.at(-1).content, input.mode);
  if (input.intent === 'auto' && !input.url) input.intent = 'chat';
  if (input.intent !== 'chat' && !input.url) throw new Error('执行测试需要填写测试网址。提问时可以直接输入问题。');
  if (input.url) {
    const url = new URL(input.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('请输入有效的 HTTP 或 HTTPS 测试网址。');
  }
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

const pending = new Set();

export async function testConversation(input, config, client, login) {
  const id = input.conversationId;
  if (id && pending.has(id)) throw new Error('当前对话正在处理上一条消息，请稍后再发送。');
  if (id) pending.add(id);
  try {
    if (id) input = await prepareTurn(input, client);
    if (input.intent === 'auto') {
      const clarification = await understandTurn(input, config);
      if (clarification) return await replyToTurn(input, clarification, [], input.routingUsage);
    }
    if (input.intent === 'chat') return await discuss(input, config);
    if (input.intent === 'deep') input.explorationLevel = 'deep';
    if (input.intent === 'target') input.explorationLevel = 'standard';
    return await execute(input, config, login);
  } finally {
    pending.delete(id);
  }
}

async function execute(input, config, login) {
  if (!['deep', 'standard', 'target', 'resume'].includes(input.intent)) throw new Error('未确认执行目标，未打开网页。');
  const previous = await explorationContext(input);
  const profile = explorationLevels[input.explorationLevel];
  const name = input.intent === 'resume' ? '继续补测' : input.intent === 'target' ? '指定测试' : profile.label;
  const reply = (input.missing?.length ? `有 ${input.missing.length} 份历史附件在当前浏览器中不可用。` : '')
    + (input.reusedFiles ? `已复用 ${input.reusedFiles} 份附件的解析结果。` : '')
    + '已启动' + name + (input.targetIds?.length ? ' · ' + input.targetIds.join('、') : '') + '。AI 将根据目标和证据决定何时结束，本轮限时 ' + input.durationMinutes + ' 分钟。';
  const sources = input.sources.map((source, index) => ({ ...source,
    content: `附件来源：第 ${input.attachments[index].messageIndex + 1} 条消息，${source.name}\n${source.content}` }));
  const session = typeof login === 'function' ? login() : login;
  if (session && input.tabRequest) throw new Error('独立登录和 Chrome 标签页不能同时使用。');
  const { rounds, ...request } = input;
  const run = await startExploration({ ...request, sources, reply }, config, previous, session);
  return { reply, questions: [], run, warnings: [] };
}
