/** One router for every HTTP entry point. Used by `api/index.js` (Vercel) and `scripts/server.js` (local, container). */
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function createRouter(app) {
  return async function route(req) {
    const path = new URL(req.url).pathname;
    try {
      if (path === '/health') return json(200, await app.health());
      if (path === '/mcp') return await app.mcp(req);
      if (path === '/api/eval/token') return await app.evalToken(req);
      if (path === '/api/chat' || path.startsWith('/api/chat/')) return await app.chat(req);
      if (path.startsWith('/api/')) return await app.rest(req);
      return json(404, { error: 'NOT_FOUND' });
    } catch (e) {
      console.error('request failed', req.method, path, e?.message); // never log bodies or tokens
      return json(500, { error: 'INTERNAL_ERROR' });
    }
  };
}
