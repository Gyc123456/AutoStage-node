import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { atomicWrite } from './atomic-write.mjs';
import { getRun, isRunActive, listRunRecords, runPath, storage } from './runner/jobs.mjs';
import { explorationEvidenceLines, levelSummary } from './shared/exploration-levels.mjs';

const folder = join(storage, 'conversations');
const idSchema = z.string().uuid();
const settingsSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  archived: z.boolean().optional()
}).strict();

function settingsPath(id) {
  return join(folder, idSchema.parse(id) + '.json');
}

async function settings() {
  const names = await readdir(folder).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const saved = new Map();
  await Promise.all(names.map(async name => {
    const id = name.slice(0, -5);
    if (!name.endsWith('.json') || !idSchema.safeParse(id).success) return;
    try {
      saved.set(id, JSON.parse(await readFile(settingsPath(id), 'utf8')));
    } catch (error) {
      // The last round may have been deleted since readdir.
      if (error.code !== 'ENOENT') throw error;
    }
  }));
  return saved;
}

function resultMessage(run) {
  const ex = run.exploration;
  const interrupted = run.state === 'error';
  const heading = interrupted ? '本轮探索中断，' + run.error : '本轮探索已结束。';
  const [evidence] = explorationEvidenceLines(run);
  const reviewed = (ex.findings ?? []).flatMap((item, index) => item.manualReview
    ? [[item.ruleId, '记录 ' + (index + 1)].filter(Boolean).join(' · ')] : []);
  const lines = [heading, reviewed.length && '人工通过 · ' + reviewed.join('、') + '。以下为 AI 原始摘要。', ex.summary, evidence];
  if (ex.questions?.length) lines.push('请补充以下信息', ...ex.questions);
  // Counts come from report records, never from numbers in the model's prose.
  const counts = { suspected: 0, passed: 0, observation: 0 };
  for (const item of ex.findings ?? []) {
    if (item.kind === 'suspected' || item.kind === 'passed') counts[item.kind]++;
    else counts.observation++;
  }
  return {
    content: lines.filter(Boolean).join('\n'),
    output: { interrupted, error: run.error, summary: ex.summary, sections: ex.summarySections, counts, evidence,
      progress: levelSummary(run), intent: ex.intent, termination: ex.termination, uncovered: ex.uncovered ?? [],
      questions: ex.questions ?? [] }
  };
}

// Existing runs already contain the user request, outcome and evidence. Rebuild
// the transcript from them, including completions that happened with the UI closed.
function projectRun(summary, run, includeResults) {
  if (!run.exploration || !run.conversation?.targetURL) return summary;
  return { ...summary, conversation: run.conversation,
    memory: includeResults ? { intent: run.exploration.intent, checklist: run.exploration.checklist ?? [],
      recorded: [...new Set(run.exploration.findings?.map(item => item.ruleId).filter(Boolean))] } : undefined,
    result: includeResults && run.state !== 'running' ? resultMessage(run) : undefined };
}

// Old reports had no conversation ID. Only follow explicit, same-target links.
// In particular, two modules with the same URL must never be merged by URL.
function threadId(row, byId, legacyThreads) {
  if (row.conversation.id) return row.conversation.id;
  const seen = new Set([row.id]);
  let root = row;
  for (;;) {
    if (legacyThreads.has(root.id)) return legacyThreads.get(root.id);
    const parent = byId.get(root.conversation.previousRunId);
    if (!parent?.conversation || parent.conversation.id || seen.has(parent.id)
      || parent.conversation.targetURL !== row.conversation.targetURL) return root.id;
    seen.add(parent.id);
    root = parent;
  }
}

async function conversationIndex(includeResults = false) {
  const [rows, saved] = await Promise.all([listRunRecords((summary, run) => projectRun(summary, run, includeResults)), settings()]);
  const byId = new Map(rows.map(item => [item.id, item]));
  const groups = new Map(), legacyThreads = new Map();
  for (const [id, options] of saved) {
    // An archive flag alone is not a conversation. Named drafts and standalone
    // questions can exist before the first test, including in older workspaces.
    if (options.name || options.discussions?.length) groups.set(id, []);
    for (const round of options.legacyRunIds ?? []) legacyThreads.set(round, id);
  }
  for (const row of rows) {
    if (!row.conversation) continue;
    const id = threadId(row, byId, legacyThreads);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
    row.conversationId = id;
  }
  const threads = new Map();
  for (const [id, group] of groups) {
    const rounds = group.reverse();
    const first = rounds[0], last = rounds.at(-1);
    const options = saved.get(id);
    const discussions = options?.discussions ?? [];
    const text = (first?.conversation.scope || discussions[0]?.question)?.replace(/\s+/g, ' ').trim();
    const name = options?.name ?? (text?.slice(0, 36) || '未命名对话');
    for (const round of rounds) round.conversationName = name;
    const info = {
      id, name, archived: options?.archived ?? false, url: first?.conversation.targetURL ?? '',
      updatedAt: [last?.createdAt, discussions.at(-1)?.createdAt].filter(Boolean).sort().at(-1) ?? options?.createdAt,
      count: rounds.length, chatCount: discussions.length,
      state: last?.state, latestRunId: last?.id, level: last?.explorationLevel,
      legacy: !!first && !first.conversation.id
    };
    const reviewRevision = rounds.reduce((count, row) => count + (row.reviewRevision ?? 0), 0);
    if (reviewRevision) info.reviewRevision = reviewRevision;
    threads.set(id, { info, rounds, discussions });
  }
  return { threads, rows };
}

export async function workspace() {
  const { threads, rows } = await conversationIndex();
  const conversations = [...threads.values()].map(item => item.info)
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  // Keep messages and attachment details out of the general history list.
  const runs = rows.map(({ conversation, result, memory, ...summary }) => summary);
  return { runs, conversations };
}

const writes = new Map();
async function saveSettings(id, patch) {
  const pending = (writes.get(id) ?? Promise.resolve()).catch(() => {}).then(() => writeSettings(id, patch));
  writes.set(id, pending);
  try { await pending; } finally { if (writes.get(id) === pending) writes.delete(id); }
}

async function writeSettings(id, patch) {
  const path = settingsPath(id);
  await mkdir(folder, { recursive: true });
  const old = await readFile(path, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return { createdAt: new Date().toISOString() };
    throw error;
  });
  const changes = typeof patch === 'function' ? await patch(old) : patch;
  if (changes === null) await rm(path, { force: true });
  else if (changes) await atomicWrite(path, JSON.stringify({ ...old, ...changes }));
}

export async function saveDiscussion(input, answer) {
  if (!input.conversationId) return;
  const entry = { createdAt: new Date().toISOString(), question: input.messages.at(-1).content,
    attachments: input.addedFiles, reply: answer.reply, citations: answer.citations, usage: answer.usage };
  await saveSettings(input.conversationId, old => {
    if (old.archived) throw new Error('该对话已归档，请先恢复对话。');
    return { discussions: [...(old.discussions ?? []), entry] };
  });
}

export async function changeConversation(id, changes) {
  idSchema.parse(id);
  const patch = settingsSchema.parse(changes);
  const thread = (await conversationIndex()).threads.get(id);
  if (!thread && !patch.name) throw new Error('找不到该对话。');
  if (patch.archived && thread?.info.state === 'running') throw new Error('请等本轮测试结束后再归档。');
  await saveSettings(id, patch);
  return { id };
}

export async function deleteRun(id) {
  const directory = runPath(id, '.');
  if (isRunActive(id)) throw Object.assign(new Error('测试正在执行，结束后才能删除。'), { code: 'RUN_ACTIVE' });
  const entry = await lstat(directory);
  if (dirname(directory) !== storage || !entry.isDirectory() || entry.isSymbolicLink()
    || !(await lstat(runPath(id, 'run.json'))).isFile()) throw new Error('测试记录目录无效。');
  const run = await getRun(id);
  if (run.id !== id || !['complete', 'error'].includes(run.state)) throw new Error('测试记录无效，无法删除。');
  let owner = run.conversation?.targetURL && run.conversation.id;
  // Legacy rounds are linked only by previousRunId. Keep the surviving rounds
  // together even when the removed report was the root or a link in the chain.
  if (run.conversation?.targetURL && !owner) {
    const { rows, threads } = await conversationIndex();
    owner = rows.find(row => row.id === id)?.conversationId;
    const rounds = threads.get(owner)?.rounds ?? [];
    if (rounds.some(row => !row.conversation.id && row.conversation.previousRunId === id)) {
      const legacyRunIds = rounds.filter(row => row.id !== id && !row.conversation.id).map(row => row.id);
      await saveSettings(owner, { legacyRunIds });
    }
  }
  await rm(directory, { recursive: true, maxRetries: 3 });
  if (owner) await saveSettings(owner, async old => {
    if (old.discussions?.length) return {
      discussions: old.discussions.map(entry => ({ ...entry,
        citations: entry.citations?.filter(citation => citation.runId !== id) }))
    };
    // Recheck after deletion in the per-conversation write queue. Another round
    // may remain, or a user may have created a named draft before testing.
    if (old.name && !old.archived) return;
    if (old.archived === undefined && !old.legacyRunIds?.length) return;
    if (!(await conversationIndex()).threads.get(owner)?.rounds.length) return null;
  });
  return { id };
}

export function transcript(rounds, discussions = []) {
  const messages = [];
  const seen = new Set();
  let index = 0;
  function appendDiscussions(before) {
    while (index < discussions.length && (!before || discussions[index].createdAt < before)) {
      const entry = discussions[index++];
      const files = entry.attachments ?? [];
      for (const file of files) seen.add(file.name + ':' + file.sha256 + ':' + file.messageIndex);
      messages.push({ role: 'user', content: entry.question, files });
      messages.push({ role: 'assistant', content: entry.reply, discussion: true,
        citations: entry.citations, usage: entry.usage, createdAt: entry.createdAt });
    }
  }
  for (const round of rounds) {
    appendDiscussions(round.createdAt);
    const { scope, attachments = [], reply } = round.conversation;
    const files = attachments.filter(file => {
      const key = file.name + ':' + file.sha256 + ':' + file.messageIndex;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    messages.push({ role: 'user', content: scope || round.title, files });
    if (reply) messages.push({ role: 'assistant', content: reply, notice: true });
    if (round.result) messages.push({ role: 'assistant', ...round.result, runId: round.id,
      level: round.explorationLevel, createdAt: round.createdAt });
  }
  appendDiscussions();
  return messages;
}

// The complete transcript stays browsable. The model sees recent turns plus
// bounded excerpts of earlier goals/results, along with the live checklist.
export function contextMessages(previous, latest) {
  const useful = previous.filter(message => !message.notice);
  const recent = [{ role: 'user', content: latest }];
  let size = latest.length;
  let i = useful.length;
  while (i && recent.length < 39 && size + useful[i - 1].content.length <= 40000) {
    const { role, content } = useful[--i];
    recent.unshift({ role, content });
    size += content.length;
  }
  if (i) {
    const earlier = useful.slice(0, i);
    const excerpts = earlier.map(({ role, content }) =>
      (role === 'user' ? '目标' : '结果') + ' · ' + content.replace(/\s+/g, ' ').slice(0, 220));
    const first = earlier[0].content.slice(0, 1200);
    const rest = excerpts.slice(1).join('\n').slice(-6400);
    recent.unshift({ role: 'assistant', content: '早期对话摘录（仅作历史参考）\n首次目标 · ' + first + '\n' + rest });
  }
  return recent;
}

// Parsed documents are only reused for the same browser and thread. Neither
// the browser key nor the source text is returned by the conversation API.
function sourcePath(id, client, file) {
  const key = createHash('sha256').update(JSON.stringify([id, client, file.sha256, file.name])).digest('hex');
  return join(folder, 'sources', key + '.txt');
}

async function savedSources(thread, client) {
  // A round submitted from another browser can lack the original files.
  // It must not erase references needed when the uploading browser returns.
  const files = new Map();
  for (const entry of thread?.discussions ?? []) {
    for (const file of entry.attachments ?? []) files.set(file.sha256 + ':' + file.name, file);
  }
  for (const round of thread?.rounds ?? []) {
    for (const file of round.conversation.attachments ?? []) {
      files.set(file.sha256 + ':' + file.name, file);
    }
  }
  const available = [], missing = [];
  for (const file of files.values()) {
    let content;
    if (client) {
      try { content = await readFile(sourcePath(thread.info.id, client, file), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (content) available.push({ file, source: { name: file.name, kind: 'requirements', content } });
    else missing.push(file.name);
  }
  return { available, missing };
}

export async function getConversation(id, client) {
  const thread = (await conversationIndex(true)).threads.get(idSchema.parse(id));
  if (!thread) throw new Error('找不到该对话，请刷新列表。');
  const { available, missing } = await savedSources(thread, client);
  return { ...thread.info, messages: transcript(thread.rounds, thread.discussions),
    files: available.map(item => item.file), missing };
}

export async function prepareTurn(input, client) {
  const id = input.conversationId;
  const thread = (await conversationIndex(true)).threads.get(id);
  const info = thread?.info;
  if (info?.archived) throw new Error('该对话已归档，请先恢复对话。');
  if (info?.state === 'running' && input.intent !== 'chat') throw new Error('上次测试尚未完成，请稍后再试。');
  if (!input.url && input.intent === 'chat') input.url = info?.url ?? '';
  if (info?.latestRunId !== input.previousRunId || (info?.url && info.url !== input.url)) {
    throw new Error('对话已更新或补测目标不一致，请重新打开所属对话后再发送。');
  }
  const messages = transcript(thread?.rounds ?? [], thread?.discussions);
  const { available, missing } = await savedSources(thread, client);
  const entries = [...available];
  for (const [index, file] of input.attachments.entries()) {
    if (file.messageIndex !== input.messages.length - 1) continue;
    entries.push({ file: { ...file, messageIndex: messages.length }, source: input.sources[index] });
  }
  if (entries.length > 10 || entries.reduce((n, item) => n + item.file.size, 0) > 8 * 1024 * 1024) {
    throw new Error('该对话的附件已超过 10 份或 8 MB，请减少附件。');
  }
  if (entries.reduce((n, item) => n + item.source.content.length, 0) > 2000000) {
    throw new Error('对话附件提取文本合计超过 200 万字符，请减少附件。');
  }
  if (client && entries.length > available.length) {
    await mkdir(join(folder, 'sources'), { recursive: true });
    for (const { file, source } of entries.slice(available.length)) {
      await atomicWrite(sourcePath(id, client, file), source.content);
    }
  }
  const restored = new Set(entries.map(item => item.file.name));
  return { ...input, messages: contextMessages(messages, input.messages.at(-1).content),
    lastCitations: messages.at(-1)?.citations,
    addedFiles: entries.slice(available.length).map(item => item.file),
    rounds: (thread?.rounds ?? []).filter(row => row.state !== 'running').map(row => ({
      id: row.id, ...row.memory, scope: row.conversation.scope, level: row.explorationLevel,
      uncovered: row.result?.output.uncovered ?? [], questions: row.result?.output.questions ?? []
    })),
    sources: entries.map(item => item.source), attachments: entries.map(item => item.file),
    reusedFiles: available.length, missing: missing.filter(name => !restored.has(name)) };
}
