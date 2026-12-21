import { writeFile, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

export async function atomicWrite(path, content) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, content);
  try {
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); return; }
      catch (error) {
        // Windows readers and antivirus can briefly hold the destination open.
        if (attempt >= 9 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
  } finally { await unlink(temporary).catch(() => {}); }
}
