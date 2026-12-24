import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const host = '127.0.0.1';
const types = { html: 'text/html; charset=utf-8', svg: 'image/svg+xml', css: 'text/css', js: 'text/javascript' };

// The native window adds a per-launch header. Only the synthetic test fixture
// needs to be available to a separate Playwright browser.
export async function startDesktop(serve) {
  const ticket = randomUUID();
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    const deny = status => res.writeHead(status).end();
    if (req.headers.host !== host + ':' + server.address().port) return deny(403);
    if (['/demo', '/demo/form.js', '/demo/calculate'].includes(path)) return serve(req, res);
    if (req.headers['x-autostage-desktop'] !== ticket) return deny(403);
    if (path.startsWith('/api/')) return serve(req, res);
    if (req.method !== 'GET') return deny(405);
    if (path !== '/' && path !== '/autostage.svg' && !/^\/assets\/[\w.-]+\.(js|css)$/.test(path)) return deny(404);
    const name = path === '/' ? 'index.html' : path.slice(1);
    readFile(new URL('../web/' + name, import.meta.url)).then(bytes => {
      res.writeHead(200, {
        'Content-Type': types[name.split('.').pop()],
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
      });
      res.end(bytes);
    }, () => deny(404));
  });

  // Keep a stable localStorage origin for conversation attachments, even
  // after installing an update. Never connect to an existing listener.
  const portFile = join(process.env.AUTOSTAGE_STORAGE, 'desktop-port');
  const preferred = Number(await readFile(portFile, 'utf8').catch(() => 0));
  const listen = port => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    await listen(Number.isInteger(preferred) && preferred >= 1024 && preferred <= 65535 ? preferred : 0);
  } catch (error) {
    if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    await listen(0);
  }
  const port = server.address().port;
  await writeFile(portFile, String(port));
  process.once('disconnect', () => process.exit(0));
  process.send({ port, ticket });
}
