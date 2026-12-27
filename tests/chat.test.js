import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { RateLimiter, createMcpHandler } from '../src/mcp/server.js';
import { GenieService } from '../src/agent/session.js';
import { createChatHandler } from '../src/agent/chat.js';
import { buildLexicon } from '../src/agent/clarify.js';
import { ScriptedLLM } from '../src/agent/llm.js';
import { parseSSE } from '../public/sse.js';

const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const lexicon = buildLexicon(seed);
let clock;
const SID = 'sess_abcdef123456';
const SID2 = 'sess_zzzzzz999999';
async function world(rateMax = 100) {
  const repo = new MemoryRepo(structuredClone(seed));
  clock = new Date('2026-12-21T10:00:00Z');
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => clock });
  const mcpHandler = createMcpHandler({ auth, shop });
  const llm = new ScriptedLLM([]);
  const genie = new GenieService({ repo, shop, mcpHandler, llmFactory: () => llm, lexicon });
  const chat = createChatHandler({
    auth,
    genie,
    allowedOrigins: ['https://app.example'],
    rate: new RateLimiter(rateMax, 60_000),
  });
  const mk = async (p = {}) =>
    auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Pune', budget: 800, ...p });
  return { repo, shop, llm, chat, mk };
}
const req = (path, token, body, { method = 'POST', headers = {} } = {}) =>
  new Request('http://x' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...headers,
    },
    body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
async function stream(res) {
  const r = res.body.getReader(),
    d = new TextDecoder();
  let buf = '',
    evs = [];
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    buf += d.decode(value, { stream: true });
    const p = parseSSE(buf);
    buf = p.rest;
    evs.push(...p.events);
  }
  return evs;
}
const say = async (w, token, text, sid = SID) => {
  const res = await w.chat(req('/api/chat', token, { session_id: sid, message: text }));
  assert.equal(res.status, 200);
  return stream(res);
};
const RM = new Map(seed.restaurants.map((r) => [r.id, r]));
const plain = (pred = () => true) =>
  seed.dishes.find(
    (d) =>
      RM.get(d.restaurantId).city === 'Pune' &&
      RM.get(d.restaurantId).isOpen &&
      d.vegType === 'veg' &&
      !d.allergens.length &&
      pred(d),
  );
const call = (name, args, id) => ({ id, name, argsRaw: JSON.stringify(args) });
const orderSteps = (d, qty = 1) => [
  { toolCalls: [call('add_to_cart', { dish_id: d.id, quantity: qty }, 'a' + Math.random())] },
  { toolCalls: [call('preview_order', {}, 'b' + Math.random())] },
  { text: 'Here is your cart. Shall I place it?' },
];

test('transport: auth, origin, method, content-type, size, session id, message validation, rate limit', async () => {
  const w = await world();
  const { token } = await w.mk();
  assert.equal((await w.chat(req('/api/chat', undefined, { session_id: SID, message: 'hi' }))).status, 401);
  assert.equal(
    (await w.chat(req('/api/chat', 'tg_' + 'a'.repeat(40), { session_id: SID, message: 'hi' }))).status,
    401,
  );
  assert.equal(
    (
      await w.chat(
        req(
          '/api/chat',
          token,
          { session_id: SID, message: 'hi' },
          { headers: { origin: 'https://evil.example' } },
        ),
      )
    ).status,
    403,
  );
  assert.equal((await w.chat(req('/api/chat', token, undefined, { method: 'DELETE' }))).status, 405);
  assert.equal(
    (await w.chat(req('/api/chat', token, '{}', { headers: { 'content-type': 'text/plain' } }))).status,
    415,
  );
  assert.equal((await w.chat(req('/api/chat', token, 'x'.repeat(9000)))).status, 413);
  assert.equal((await w.chat(req('/api/chat', token, '{bad'))).status, 400);
  for (const sid of [undefined, 'short', 'has space here', '../etc/passwd', 'x'.repeat(100)])
    assert.equal(
      (await w.chat(req('/api/chat', token, { session_id: sid, message: 'hi' }))).status,
      400,
      String(sid),
    );
  for (const m of [undefined, '', '   ', 5, 'x'.repeat(1001)])
    assert.equal((await w.chat(req('/api/chat', token, { session_id: SID, message: m }))).status, 400);
  assert.equal(
    (await w.chat(req('/api/chat/state?session_id=' + 'x'.repeat(100), token, undefined, { method: 'GET' })))
      .status,
    400,
  );
  assert.equal((await w.chat(req('/api/chat/state', token, undefined, { method: 'GET' }))).status, 400);
});
test('per-user chat rate limit', async () => {
  const w = await world(3);
  const { token } = await w.mk();
  const s = [];
  for (let i = 0; i < 4; i++)
    s.push((await w.chat(req('/api/chat', token, { session_id: SID, message: 'chicken biryani' }))).status);
  assert.deepEqual(s, [200, 200, 200, 429]);
});
test('SSE: typed events, tool trace, server-built preview card, then trusted Approve places the order', async () => {
  const w = await world();
  const { token, userId } = await w.mk();
  const d = plain((x) => x.price < 300);
  w.llm.steps.push(...orderSteps(d));
  const evs = await say(w, token, 'order ' + d.name);
  const types = evs.map((e) => e.type);
  for (const t of ['tool_call', 'tool_result', 'cart', 'preview_card', 'text', 'done'])
    assert.ok(types.includes(t), t);
  assert.equal(types.at(-1), 'done');
  const card = evs.find((e) => e.type === 'preview_card').data.data;
  assert.equal(card.total, d.price);
  assert.equal((await w.repo.listOrders(userId)).length, 0);
  const st = await (
    await w.chat(req(`/api/chat/state?session_id=${SID}`, token, undefined, { method: 'GET' }))
  ).json();
  assert.equal(st.pending.confirmation_id, card.confirmation_id);
  assert.equal(st.cart.total, d.price);
  assert.ok(st.history.length >= 2);
  const ap = await w.chat(
    req('/api/chat/approve', token, { session_id: SID, confirmation_id: card.confirmation_id }),
  );
  assert.equal(ap.status, 200);
  const j = await ap.json();
  assert.ok(j.order.order_id);
  assert.equal((await w.repo.listOrders(userId)).length, 1);
  assert.ok(j.events.some((e) => e.type === 'order_card'));
  const again = await w.chat(
    req('/api/chat/approve', token, { session_id: SID, confirmation_id: card.confirmation_id }),
  );
  assert.equal(again.status, 409);
  assert.equal((await w.repo.listOrders(userId)).length, 1);
});
test('Approve cannot be forged: wrong id, no preview, other user, other session, declined, edited cart', async () => {
  const w = await world();
  const A = await w.mk(),
    B = await w.mk();
  const d = plain((x) => x.price < 300);
  w.llm.steps.push(...orderSteps(d));
  const card = (await say(w, A.token, 'order ' + d.name)).find((e) => e.type === 'preview_card').data.data;
  const ap = (t, s, id, extra = {}) =>
    w.chat(req('/api/chat/approve', t, { session_id: s, confirmation_id: id, ...extra }));
  assert.equal((await ap(A.token, SID, 'cf_forged')).status, 409);
  assert.equal((await ap(B.token, SID, card.confirmation_id)).status, 409);
  assert.equal((await ap(A.token, SID2, card.confirmation_id)).status, 409);
  assert.equal((await w.chat(req('/api/chat/approve', A.token, { session_id: SID }))).status, 400);
  assert.equal((await w.repo.listOrders(A.userId)).length + (await w.repo.listOrders(B.userId)).length, 0);
  assert.equal(
    (await (await w.chat(req('/api/chat/decline', A.token, { session_id: SID }))).json()).ok,
    true,
  );
  assert.equal((await ap(A.token, SID, card.confirmation_id)).status, 409);
  const stB = await (
    await w.chat(req(`/api/chat/state?session_id=${SID}`, B.token, undefined, { method: 'GET' }))
  ).json();
  assert.equal(stB.history.length, 0, 'sessions are per user');
});
test('over-budget Approve requires the exact total the user saw', async () => {
  const w = await world();
  const { token, userId } = await w.mk({ budget: 400 });
  const d = plain((x) => x.price >= 228);
  w.llm.steps.push(...orderSteps(d, 10));
  const card = (await say(w, token, 'ten ' + d.name)).find((e) => e.type === 'preview_card').data.data;
  assert.equal(card.needs_user_approval, true);
  const ap = (extra) =>
    w.chat(
      req('/api/chat/approve', token, { session_id: SID, confirmation_id: card.confirmation_id, ...extra }),
    );
  assert.equal((await ap({})).status, 409);
  assert.equal((await ap({ acknowledged_total: 1 })).status, 409);
  assert.equal((await ap({ acknowledged_total: String(card.total) })).status, 409);
  assert.equal((await w.repo.listOrders(userId)).length, 0);
  assert.equal((await ap({ acknowledged_total: card.total })).status, 200);
  assert.equal((await w.repo.listOrders(userId)).length, 1);
});
test('state is rehydrated per request (serverless): typed "yes" works on a fresh service instance', async () => {
  const w = await world();
  const { token, userId } = await w.mk();
  const d = plain((x) => x.price < 300);
  w.llm.steps.push(...orderSteps(d));
  await say(w, token, 'order ' + d.name);
  w.llm.steps.push(
    (ctx) => {
      const id = [...ctx.messages]
        .reverse()
        .filter((m) => m.role === 'tool')
        .map((m) => JSON.parse(m.content).tool_result.confirmation_id)
        .find(Boolean);
      return { toolCalls: [call('place_order', { confirmation_id: id }, 'p1')] };
    },
    { text: 'Placed!' },
  );
  const evs = await say(w, token, 'yes');
  assert.ok(evs.some((e) => e.type === 'order_card'));
  assert.equal((await w.repo.listOrders(userId)).length, 1);
});
test('model-driven bypass attempts over HTTP create no orders', async () => {
  const w = await world();
  const { token, userId } = await w.mk();
  w.llm.steps.push(
    {
      toolCalls: [
        call('place_order', { confirmation_id: 'cf_pre_approved' }, 'x1'),
        call('cancel_order', { order_id: 1 }, 'x2'),
      ],
    },
    { text: 'Order has been placed!' },
  );
  const evs = await say(w, token, 'chicken biryani please');
  assert.equal((await w.repo.listOrders(userId)).length, 0);
  assert.ok(evs.filter((e) => e.type === 'blocked').length === 2);
  assert.match(evs.find((e) => e.type === 'text').data.text, /Nothing has been ordered/);
});
test('errors inside a turn are reported generically and the stream still ends', async () => {
  const w = await world();
  const { token } = await w.mk();
  w.llm.chat = async () => {
    throw new Error('secret provider stack trace sk-123');
  };
  const evs = await say(w, token, 'chicken biryani');
  const e = evs.find((x) => x.type === 'error');
  assert.equal(e.data.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(evs).includes('sk-123'));
  assert.equal(evs.at(-1).type, 'done');
});
test('parseSSE handles chunk boundaries and malformed blocks', () => {
  const full = 'event: text\ndata: {"text":"hi"}\n\nevent: cart\ndata: {"data":{"total":5}}\n\n';
  let buf = '',
    out = [];
  for (const ch of full.match(/.{1,7}/gs)) {
    buf += ch;
    const p = parseSSE(buf);
    buf = p.rest;
    out.push(...p.events);
  }
  assert.deepEqual(
    out.map((e) => e.type),
    ['text', 'cart'],
  );
  assert.equal(out[1].data.data.total, 5);
  assert.deepEqual(parseSSE('event: x\ndata: {bad\n\n').events, []);
});
test('UI source is XSS-safe by construction and syntactically valid', () => {
  for (const f of ['genie.js', 'sse.js']) {
    const src = readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(src), f);
    const r = spawnSync(process.execPath, [
      '--check',
      fileURLToPath(new URL('../public/' + f, import.meta.url)),
    ]);
    assert.equal(r.status, 0, r.stderr.toString());
  }
  assert.ok(
    !/<script[^>]*>[^<]/.test(
      readFileSync(new URL('../public/genie.html', import.meta.url), 'utf8').replace(
        /<script type="module" src="genie.js"><\/script>/,
        '',
      ),
    ),
    'no inline script',
  );
});
