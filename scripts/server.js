// Plain Node server for local use or a container. On Vercel, api/index.js does this job instead.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getApp } from '../src/app.js';
import { createRouter } from '../src/http.js';

const route = createRouter(await getApp(process.env));
const port = Number(process.env.PORT ?? 3000);
const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const files = {
  '/': ['genie.html', HTML],
  '/genie.html': ['genie.html', HTML],
  '/genie.js': ['genie.js', JS],
  '/sse.js': ['sse.js', JS],
  '/voice.js': ['voice.js', JS],
};
const MAX_BODY = 65536;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

createServer(async (incoming, outgoing) => {
  const url = new URL(incoming.url ?? '/', 'http://localhost');
  try {
    if (incoming.method === 'GET' && Object.hasOwn(files, url.pathname)) {
      const [file, type] = files[url.pathname];
      outgoing.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      outgoing.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
      return;
    }
    const hasBody = !['GET', 'HEAD'].includes(incoming.method);
    const body = hasBody ? await readBody(incoming) : undefined;
    if (body === null) {
      outgoing.writeHead(413).end();
      return;
    }
    const res = await route(new Request(url, { method: incoming.method, headers: incoming.headers, body }));
    outgoing.writeHead(res.status, Object.fromEntries(res.headers));
    // pipeline also cancels the source when the browser leaves
    if (res.body) await pipeline(Readable.fromWeb(res.body), outgoing).catch(() => {});
    else outgoing.end();
  } catch (e) {
    console.error('server error', e?.message);
    if (!outgoing.headersSent) outgoing.writeHead(500);
    outgoing.end();
  }
}).listen(port, () => console.log(`Twiggy Genie: http://localhost:${port}`));
