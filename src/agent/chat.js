import { RateLimiter } from '../mcp/server.js';
import { SESSION_ID } from './session.js';
import { LLMError } from './llm.js';

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
const enc = new TextEncoder();
const sse = (type, data) => enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

/** Web-standard handler for /api/chat, /api/chat/approve, /api/chat/decline (POST) and /api/chat/state (GET).
 *  Auth is an Authorization bearer header (same token as MCP): browsers never attach it automatically, so there is no CSRF surface. */
export function createChatHandler({
  auth,
  genie,
  allowedOrigins,
  rate = new RateLimiter(20, 60_000),
  answerWithinMs = 40_000, // the page gives up at 45 s
}) {
  return async function handle(req) {
    const deadline = Date.now() + answerWithinMs;
    const origin = req.headers.get('origin');
    if (origin && allowedOrigins && !allowedOrigins.includes(origin))
      return json(403, { error: 'origin not allowed' });
    const header = req.headers.get('authorization');
    const user = await auth.authenticate(header);
    if (!user)
      return json(
        401,
        { error: 'missing or invalid bearer token' },
        { 'www-authenticate': 'Bearer realm="twiggy-genie"' },
      );
    const token = header.replace(/^Bearer\s+/, '');
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');

    if (req.method === 'GET' && path.endsWith('/api/chat/state')) {
      const r = await genie.state(user, token, url.searchParams.get('session_id'));
      return r.ok ? json(200, r) : json(400, r);
    }
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' }, { allow: 'GET, POST' });
    if (!(req.headers.get('content-type') ?? '').includes('application/json'))
      return json(415, { error: 'content-type must be application/json' });
    const text = await req.text();
    if (text.length > 8192) return json(413, { error: 'body too large' });
    let b;
    try {
      b = JSON.parse(text);
    } catch {
      return json(400, { error: 'invalid JSON' });
    }
    if (!b || typeof b !== 'object' || typeof b.session_id !== 'string' || !SESSION_ID.test(b.session_id))
      return json(400, { error: 'invalid session_id' });
    if (!(await rate.hit(`chat:${user.id}`))) return json(429, { error: 'too many requests' });

    if (path.endsWith('/api/chat/approve')) {
      if (typeof b.confirmation_id !== 'string') return json(400, { error: 'confirmation_id required' });
      const events = [];
      const r = await genie.approve(
        user,
        token,
        b.session_id,
        { confirmationId: b.confirmation_id, acknowledgedTotal: b.acknowledged_total },
        (e) => events.push(e),
      );
      return json(r.ok ? 200 : 409, { ...r, events });
    }
    if (path.endsWith('/api/chat/decline')) {
      const r = await genie.decline(user, token, b.session_id, () => {});
      return json(200, r);
    }
    if (!path.endsWith('/api/chat')) return json(404, { error: 'not found' });
    if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 1000)
      return json(400, { error: 'message must be 1-1000 characters' });

    const stream = new ReadableStream({
      async start(controller) {
        let reply = null;
        const emit = (e) => {
          const { type, ...rest } = e;
          if (type === 'text') {
            reply = rest; // held back: streamed below, once the order and price checks have passed
            return;
          }
          try {
            controller.enqueue(sse(type, rest));
          } catch {
            /* client went away */
          }
        };
        try {
          await genie.message(user, token, b.session_id, b.message, emit, { deadline });
        } catch (e) {
          console.error('chat turn failed:', e?.message);
          emit(
            e?.message === 'LOCK_TIMEOUT'
              ? {
                  type: 'error',
                  code: 'BUSY',
                  hint: 'I am still working on your last message. Please wait a moment.',
                }
              : e instanceof LLMError
                ? {
                    type: 'error',
                    code: 'AI_UNAVAILABLE',
                    hint: 'The AI service is busy. Your cart is safe. Please try again in a moment.',
                  }
                : { type: 'error', code: 'INTERNAL_ERROR', hint: 'Something went wrong. Please try again.' },
          );
        }
        if (reply) {
          // Tool calls were streamed live. The reply is streamed in small pieces only after it was checked,
          // so the user never sees a false "order placed" or a made-up price. `text` then carries the final version.
          for (const piece of reply.text.match(/\S+\s*/g) ?? []) {
            emit({ type: 'delta', text: piece });
            await new Promise((r) => setTimeout(r, 15));
          }
          try {
            controller.enqueue(sse('text', reply));
          } catch {
            /* client went away */
          }
        }
        try {
          controller.enqueue(sse('done', {}));
          controller.close();
        } catch {
          /* closed */
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  };
}
