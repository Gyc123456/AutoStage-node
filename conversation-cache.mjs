import { createHash } from 'node:crypto';
import { fileLimit, importFiles } from './import-files.mjs';

export const cacheKey = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Sliding expiry and LRU bounds keep documents and credentials out of persistent storage.
export function createConversationCache({ maxBytes = 32 * 1024 * 1024, maxEntries = 512, lifetime = 2 * 60 * 60 * 1000, now = Date.now } = {}) {
  const entries = new Map();
  const pending = new Map();
  let bytes = 0;
  function remove(key) { const entry = entries.get(key); if (entry) { bytes -= entry.size; entries.delete(key); } }
  function get(key) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= now()) { remove(key); return undefined; }
    entries.delete(key); entries.set(key, entry);
    entry.expires = now() + lifetime;
    return JSON.parse(entry.json);
  }
  function set(key, value) {
    const json = JSON.stringify(value);
    const size = Buffer.byteLength(json);
    if (size > maxBytes) return;
    for (const [id, entry] of entries) if (entry.expires <= now()) remove(id);
    remove(key);
    while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value);
    entries.set(key, { json, size, expires: now() + lifetime }); bytes += size;
  }
  async function reuse(key, work, onHit = () => {}) {
    const hit = get(key);
    if (hit !== undefined) { onHit(); return hit; }
    if (pending.has(key)) { onHit(); return structuredClone(await pending.get(key)); }
    const promise = Promise.resolve().then(work).then(value => { set(key, value); return value; });
    pending.set(key, promise);
    try { return structuredClone(await promise); } finally { pending.delete(key); }
  }
  return { get, set, reuse };
}

const parsedFiles = createConversationCache({ maxBytes: 64 * 1024 * 1024, maxEntries: 128 });

export function parseConversationFile(file, scope = '', onHit = () => {}) {
  if (!file || typeof file.name !== 'string' || typeof file.data !== 'string' || file.kind !== 'requirements') throw new Error('请上传需求或实现说明文件。');
  const bytes = Buffer.from(file.data, 'base64');
  if (!bytes.length || bytes.length > fileLimit) throw new Error('单个文件须在 4 MB 以内，且内容不能为空。');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const key = cacheKey({ version: 1, scope, name: file.name, kind: file.kind, sha256 });
  let source = parsedFiles.get(key);
  if (source) onHit();
  else { [source] = importFiles([file]); parsedFiles.set(key, source); }
  return { source, sha256 };
}
