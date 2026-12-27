// Vercel entry point. vercel.json sends /api/*, /mcp and /health here; files in public/ are served directly.
import { getApp } from '../src/app.js';
import { createRouter } from '../src/http.js';

/** Vercel normally keeps the original path after a rewrite. If it ever shows this file's own path instead,
 *  the original is still in the `__route` parameter that vercel.json adds. */
export function originalRequest(request) {
  const url = new URL(request.url);
  const route = url.searchParams.get('__route');
  if (!route) return request;
  url.searchParams.delete('__route');
  if (/^\/api\/index(\.js)?$/.test(url.pathname)) url.pathname = route;
  return new Request(url, request);
}

export default {
  async fetch(request) {
    return createRouter(await getApp())(originalRequest(request));
  },
};
