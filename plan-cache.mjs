import { createHash } from 'node:crypto';
const cache = new Map();
const pending = new Map();
let bytes = 0;
const maxBytes = 32 * 1024 * 1024;
const lifetime = 15 * 60 * 1000;

export function compactPageContext(context) {
  if (!context) return undefined;
  const { capturedAt, controls = [], ...rest } = context;
  return { ...rest, controls: controls.map(control => Object.fromEntries(Object.entries(control)
    .filter(([, value]) => value !== '' && value !== false))) };
}

export async function cachedPlanBatch(input, work, onHit = () => {}) {
  const key = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  for (const [id, item] of cache) if (item.expires < Date.now()) { bytes -= item.bytes; cache.delete(id); }
  const hit = cache.get(key);
  if (hit) { onHit(); return JSON.parse(hit.json); }
  if (pending.has(key)) { onHit(); return structuredClone(await pending.get(key)); }
  const promise = (async () => {
    const result = await work();
    const json = JSON.stringify(result);
    const size = Buffer.byteLength(json);
    if (size <= maxBytes) {
      while (cache.size >= 64 || bytes + size > maxBytes) {
        const first = cache.keys().next().value;
        bytes -= cache.get(first).bytes; cache.delete(first);
      }
      cache.set(key, { json, bytes: size, expires: Date.now() + lifetime }); bytes += size;
    }
    return result;
  })();
  pending.set(key, promise);
  try { return structuredClone(await promise); } finally { pending.delete(key); }
}
