import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const htmlPath = resolve(dir, 'aimian-v1-dashboard.html');
const planPath = resolve(dir, '2026-12-17-aimian-v1.md');
const port = Number(process.env.DASHBOARD_PORT || 4173);

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  try {
    if (urlPath === '/api/plan') {
      const [markdown, info] = await Promise.all([readFile(planPath, 'utf8'), stat(planPath)]);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ markdown, updatedAt: info.mtime.toISOString() }));
      return;
    }
    if (urlPath === '/' || urlPath === '/index.html' || urlPath === '/aimian-v1-dashboard.html') {
      const html = await readFile(htmlPath, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Server error' }));
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`Aimian plan dashboard running at http://localhost:${port}`);
});
