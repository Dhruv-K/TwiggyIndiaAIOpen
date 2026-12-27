// The intent router, the time limit, reorder, suggestions and MCP sessions.
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { createMcpHandler } from '../src/mcp/server.js';
import { GenieService, MemorySessionStore } from '../src/agent/session.js';
import { createChatHandler } from '../src/agent/chat.js';
import { buildLexicon } from '../src/agent/clarify.js';
import { OpenAICompatLLM, ScriptedLLM } from '../src/agent/llm.js';
import { parseSSE } from '../public/sse.js';

const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const lexicon = buildLexicon(seed);

async function world({ profile = {}, llm = new ScriptedLLM([]), chat = {}, ttl = 60_000 } = {}) {
  const repo = new MemoryRepo(structuredClone(seed));
  const w = { now: new Date('2026-12-27T14:00:00Z'), mcpNow: 0 };
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => w.now });
  const inside = createMcpHandler({ auth, shop });
  const mcp = createMcpHandler({
    auth,
    shop,
    sessions: new MemorySessionStore(),
    sessionTtlMs: ttl,
    now: () => w.mcpNow,
  });
  const genie = new GenieService({ repo, shop, mcpHandler: inside, llmFactory: () => llm, lexicon });
  const handler = createChatHandler({ auth, genie, ...chat });
  const make = (p = {}) =>
    auth.createEvalUser({
      diet: 'nonveg',
      allergens: [],
      city: 'Hyderabad',
      budget: 900,
      ...profile,
      ...p,
    });
  const { token, userId } = await make();
  const say = async (text) => {
    const res = await handler(
      new Request('http://x/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_id: 'sess_router_1', message: text }),
      }),
    );
    const { events } = parseSSE(await res.text());
    return {
      text: events.find((e) => e.type === 'text')?.data.text,
      error: events.find((e) => e.type === 'error')?.data,
      tools: events.filter((e) => e.type === 'tool_call').map((e) => e.data.name),
    };
  };
  const order = async (dish, qty = 1) => {
    await shop.addToCart(userId, dish, qty);
    const p = await shop.previewOrder(userId, {});
    return shop.placeOrder(userId, { confirmationId: p.confirmation_id });
  };
  const orders = async () => (await shop.listOrders(userId)).orders;
  return Object.assign(w, { repo, auth, shop, mcp, llm, make, token, userId, say, order, orders });
}
const call = (name, args = {}) => ({ id: `c${Math.random()}`, name, argsRaw: JSON.stringify(args) });
const preview = (dish, qty = 1) => [
  { toolCalls: [call('add_to_cart', { dish_id: dish, quantity: qty }), call('preview_order')] },
  { text: 'Shall I place this order?' },
];

// ---------- "yes" and "no"
test('router: "yes" right after a preview places the order without a model call', async () => {
  const w = await world();
  w.llm.steps.push(...preview('D1881'));
  await w.say('egg biryani please');
  const before = w.llm.calls;
  const r = await w.say('haan kar do');
  assert.equal(w.llm.calls, before);
  assert.deepEqual(r.tools, ['place_order']);
  assert.match(r.text, /Order #1 is placed: 1 × Egg Biryani \(Combo\)/);
  assert.equal((await w.orders()).length, 1);
});
test('router: above the budget it asks again, and only the second "yes" places the order', async () => {
  const w = await world({ profile: { budget: 300 } });
  w.llm.steps.push(...preview('D1881', 2));
  await w.say('two egg biryanis');
  assert.match((await w.say('yes')).text, /₹456, above your ₹300 budget. Place it anyway\?/);
  assert.equal((await w.orders()).length, 0);
  // The server refuses an approval that comes back faster than a person can read. The wait is real time.
  w.now = new Date(+w.now + 5000);
  assert.match((await w.say('yes')).text, /Order #1 is placed/);
});
test('router: a "yes" that may answer something else goes to the model, and the gate still holds', async () => {
  const w = await world();
  w.llm.steps.push(...preview('D1881'));
  await w.say('egg biryani please');
  w.llm.steps.push({ text: 'It is medium spicy. Would you like raita?' });
  await w.say('how spicy is it?');
  w.llm.steps.push({ text: 'We have no raita. Shall I place the biryani?' });
  const r = await w.say('yes');
  assert.deepEqual(r.tools, []);
  assert.equal((await w.orders()).length, 0);
});
test('router: "show chicken yes" can never place an order', async () => {
  const w = await world();
  w.llm.steps.push(...preview('D1881'));
  await w.say('egg biryani please');
  w.llm.steps.push(
    { toolCalls: [call('search_restaurants', { query: 'chicken' })] },
    { text: 'Here is chicken.' },
  );
  await w.say('show chicken yes');
  assert.equal((await w.orders()).length, 0);
});
test('router: "no" keeps the cart and needs no model', async () => {
  const w = await world();
  w.llm.steps.push(...preview('D1881'));
  await w.say('egg biryani please');
  const before = w.llm.calls;
  assert.match((await w.say('no')).text, /not placed/i);
  assert.equal(w.llm.calls, before);
  assert.equal((await w.shop.viewCart(w.userId)).items.length, 1);
});

// ---------- an allergy the user does not have
test('a reply that invents an allergy is corrected before the user sees it', async () => {
  const w = await world({ profile: { diet: 'veg', allergens: ['dairy'], city: 'Bengaluru', budget: 500 } });
  const wrong = 'All dessert options contain peanuts, which you are allergic to.';
  let system;
  w.llm.steps.push(
    { toolCalls: [call('search_restaurants', { cuisine: 'dessert' })] },
    (ctx) => {
      assert.doesNotMatch(ctx.messages.at(-1).content, /allergens/);
      assert.match(ctx.messages.at(-1).content, /"contains":\["peanut"\]/);
      return { text: wrong };
    },
    (ctx) => ((system = ctx.system), { text: 'Peanut Chikki is dairy-free. Shall I add one?' }),
  );
  assert.equal((await w.say('dessert')).text, 'Peanut Chikki is dairy-free. Shall I add one?');
  assert.match(system, /allergic to: dairy/);
  assert.match(system, /NOT allergic to peanut/);
  w.llm.steps.push({ text: wrong }, { text: wrong });
  assert.match((await w.say('any sweets')).text, /does not list peanut as an allergy. It lists: dairy/);
});
test('true statements about allergies are left alone', async () => {
  const w = await world({ profile: { allergens: ['dairy'] } });
  for (const [ask, reply] of [
    ['I want kheer for a big family party', 'Kheer contains milk, which you are allergic to.'],
    ['no peanuts please', 'Noted your peanut allergy.'],
    ['what is in chikki', 'It contains peanuts. You are allergic to dairy only.'],
    ['any nuts in it for a guest', 'If you are allergic to peanuts, tell me first.'],
    ['is it safe', 'You are not allergic to peanuts, so it is fine.'],
  ]) {
    const before = w.llm.calls;
    w.llm.steps.push({ text: reply });
    assert.equal((await w.say(ask)).text, reply);
    assert.equal(w.llm.calls, before + 1, reply);
  }
});
test('router: "review my order" always shows the approval card', async () => {
  const w = await world();
  await w.shop.addToCart(w.userId, 'D1881', 1);
  for (const text of ['review my order', 'checkout', 'show my cart']) {
    const r = await w.say(text);
    assert.deepEqual(r.tools, ['preview_order'], text);
    assert.match(r.text, /Your cart: 1 × Egg Biryani.*Shall I place this order\?/);
  }
  assert.equal(w.llm.calls, 0);
  assert.match((await w.say('yes')).text, /is placed/);
});

// ---------- cancelling
test('router: "cancel all" lists the orders, waits for a yes, then cancels exactly those', async () => {
  const w = await world();
  await w.order('D1881');
  await w.order('D1881');
  const ask = await w.say('cancel all my orders');
  assert.match(ask.text, /Cancel #2 .* and #1 .*\? This cannot be undone/);
  assert.ok((await w.orders()).every((o) => o.status === 'PLACED'));
  await w.order('D1881'); // placed after the question, so it is not covered by the yes
  const done = await w.say('yes');
  assert.match(done.text, /Cancelled: #2, #1/);
  assert.deepEqual(
    (await w.orders()).map((o) => o.status),
    ['PLACED', 'CANCELLED', 'CANCELLED'],
  );
  assert.equal(w.llm.calls, 0);
});
test('router: "cancel all" then anything but yes cancels nothing; too late is said plainly', async () => {
  const w = await world();
  await w.order('D1881');
  await w.say('cancel all orders');
  w.llm.steps.push({ toolCalls: [call('cancel_order', { order_id: 1 })] }, { text: 'Okay, keeping it.' });
  await w.say('wait, keep it');
  assert.equal((await w.orders())[0].status, 'PLACED');
  w.now = new Date(+w.now + 10 * 60_000);
  assert.match((await w.say('cancel all orders')).text, /no order that can still be cancelled/);
});

test('a false "cancelled" is corrected', async () => {
  const w = await world();
  await w.order('D1881');
  w.now = new Date(+w.now + 10 * 60_000);
  w.llm.steps.push({ toolCalls: [call('cancel_order', { order_id: 1 })] }, { text: 'Cancelled!' });
  assert.match((await w.say('cancel order 1')).text, /Nothing was cancelled/);
});

// ---------- repeat orders
test('router: "my usual" and "order #1 again" rebuild the cart, preview it, and wait', async () => {
  const w = await world();
  await w.order('D1881', 2);
  for (const text of ['my usual please', 'Order #1 again', 'same again']) {
    await w.shop.clearCart(w.userId);
    const r = await w.say(text);
    assert.deepEqual(r.tools, ['reorder', 'preview_order'], text);
    assert.match(r.text, /Same as order #1: 2 × Egg Biryani \(Combo\).*₹456.*Shall I place this order\?/);
  }
  assert.equal(w.llm.calls, 0);
  assert.equal((await w.orders()).length, 1);
  await w.say('yes');
  assert.equal((await w.orders()).length, 2);
});
test('reorder checks today: new allergy, new price, closed restaurant, a cart in use, foreign order', async () => {
  const w = await world();
  await w.order('D1881');
  const dish = await w.repo.getDish('D1881');
  dish.price += 10;
  const priced = await w.shop.reorder(w.userId, { orderId: 1 });
  assert.deepEqual(priced.price_changes, [{ name: dish.name, was: 228, now: 238 }]);
  assert.equal(priced.total, 238);
  assert.equal((await w.shop.reorder(w.userId, { orderId: 1 })).code, 'CART_NOT_EMPTY');
  assert.equal((await w.shop.reorder(w.userId, { orderId: 1, replaceCart: true })).ok, true);
  await w.shop.clearCart(w.userId);
  await w.auth.addAllergies(w.userId, ['egg']);
  const unsafe = await w.shop.reorder(w.userId, { orderId: 1 });
  assert.equal(unsafe.code, 'NOTHING_TO_REORDER');
  assert.match(unsafe.hint, /contains egg/);
  const other = await w.make();
  assert.equal((await w.shop.reorder(other.userId, { orderId: 1 })).code, 'ORDER_NOT_FOUND');
  (await w.repo.getRestaurant(dish.restaurantId)).isOpen = false;
  assert.match((await w.shop.reorder(w.userId, { orderId: 1 })).hint, /closed/);
});
test('ten reorders at once leave one clean cart', async () => {
  const w = await world();
  await w.order('D1881', 2);
  const all = await Promise.all(Array.from({ length: 10 }, () => w.shop.reorder(w.userId, {})));
  assert.equal(all.filter((r) => r.ok).length, 1);
  assert.ok(all.filter((r) => !r.ok).every((r) => r.code === 'CART_NOT_EMPTY'));
  assert.equal((await w.shop.viewCart(w.userId)).total, 456);
});

// ---------- restaurant in focus
test('the restaurant being discussed is remembered, and search can stay inside it', async () => {
  const w = await world();
  w.llm.steps.push(
    { toolCalls: [call('get_menu', { restaurant_id: 'R076' })] },
    { text: 'Here is the menu.' },
  );
  await w.say('show me Tiffin Express 76');
  let system;
  w.llm.steps.push(
    (ctx) => {
      system = ctx.system;
      return { toolCalls: [call('search_restaurants', { query: 'chicken', restaurant_id: 'R076' })] };
    },
    (ctx) => {
      assert.match(ctx.messages.at(-1).content, /"id":"R076"/);
      assert.doesNotMatch(ctx.messages.at(-1).content, /"id":"R004"/);
      return { text: 'Chicken there.' };
    },
  );
  await w.say('show chicken');
  assert.match(system, /Restaurant being discussed: Tiffin Express 76 \[R076\]/);
});

// ---------- suggestions
test('suggestions fit the hour, are safe and within budget, and deals are really cheaper than usual', async () => {
  const w = await world({ profile: { diet: 'jain', allergens: ['dairy'], city: 'Bengaluru', budget: 350 } });
  const s = await w.shop.suggestions(w.userId);
  assert.equal(s.meal, 'dinner'); // 19:30 in India
  const all = [...s.for_now, ...s.deals];
  assert.ok(
    s.for_now.length && all.every((d) => d.jain_friendly && !d.allergens.includes('dairy') && d.price <= 350),
  );
  const rich = await world({ profile: { city: 'Mumbai', budget: 2000 } });
  const { deals } = await rich.shop.suggestions(rich.userId);
  assert.ok(deals.length);
  for (const d of deals) assert.ok(d.saving_percent >= 20 && d.price <= d.usual_price * 0.81);
  w.now = new Date('2026-12-27T02:30:00Z');
  assert.equal((await w.shop.suggestions(w.userId)).meal, 'breakfast');
});

// ---------- time limit
test('a model that never answers: the user gets a reply in time and the cart is kept', async () => {
  const hang = (url, { signal }) =>
    new Promise((_, reject) => {
      const open = setInterval(() => {}, 50); // like an open socket, keeps the process alive
      signal.addEventListener('abort', () => {
        clearInterval(open);
        reject(signal.reason);
      });
    });
  const llm = new OpenAICompatLLM({ baseUrl: 'http://m', apiKey: 'k', model: 'm', fetchImpl: hang });
  const w = await world({ llm, chat: { answerWithinMs: 300 } });
  await w.shop.addToCart(w.userId, 'D1881', 1);
  const t0 = Date.now();
  const r = await w.say('chicken biryani');
  assert.ok(Date.now() - t0 < 1500);
  assert.match(r.text, /taking too long.*cart is saved/);
  assert.equal((await w.shop.viewCart(w.userId)).items.length, 1);
});
test('a provider that keeps saying "try later" does not use up more than the limit', async () => {
  const busy = async () => new Response('{}', { status: 429, headers: { 'retry-after': '30' } });
  const llm = new OpenAICompatLLM({ baseUrl: 'http://m', apiKey: 'k', model: 'm', fetchImpl: busy });
  const w = await world({ llm, chat: { answerWithinMs: 400 } });
  const t0 = Date.now();
  assert.match((await w.say('chicken biryani')).text, /taking too long/);
  assert.ok(Date.now() - t0 < 1500);
});
test('no price warning for the budget or the ₹2,000 limit; an invented price is still flagged', async () => {
  const w = await world({ profile: { budget: 650 } });
  w.llm.steps.push({ text: 'Your budget is ₹650, and above ₹2,000 I always ask twice.' });
  assert.doesNotMatch((await w.say('what is my budget?')).text, /don't match/);
  w.llm.steps.push({ text: 'The biryani is ₹777.' });
  assert.match((await w.say('and the biryani?')).text, /don't match/);
});

// ---------- MCP sessions
const rpc = (w, { token = w.token, method = 'POST', session, accept, body } = {}) =>
  w.mcp(
    new Request('http://x/mcp', {
      method,
      headers: {
        'content-type': 'application/json',
        accept: accept ?? 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }) : undefined,
    }),
  );
const init = { method: 'initialize', params: { protocolVersion: '2025-06-18' } };
const list = { method: 'tools/list' };
test('MCP sessions: opened at initialize, optional, private to their user, closed by DELETE', async () => {
  const w = await world();
  const session = (await rpc(w, { body: init })).headers.get('mcp-session-id');
  assert.ok(session);
  assert.equal((await rpc(w, { session, body: list })).status, 200);
  assert.equal((await rpc(w, { body: list })).status, 200); // no session: the bearer token is enough
  const other = await w.make();
  assert.equal((await rpc(w, { token: other.token, session, body: list })).status, 403);
  assert.equal((await rpc(w, { token: other.token, session, method: 'DELETE' })).status, 403);
  assert.equal((await rpc(w, { session: 'made-up', body: list })).status, 404);
  assert.equal((await rpc(w, { method: 'DELETE' })).status, 400);
  assert.equal((await rpc(w, { session, method: 'DELETE' })).status, 204);
  assert.equal((await rpc(w, { session, body: list })).status, 404);
});
test('MCP sessions: expire when idle, and use keeps them open', async () => {
  const w = await world({ ttl: 1000 });
  const session = (await rpc(w, { body: init })).headers.get('mcp-session-id');
  for (const t of [600, 1200, 1800]) {
    w.mcpNow = t;
    assert.equal((await rpc(w, { session, body: list })).status, 200, `at ${t}`);
  }
  w.mcpNow = 5000;
  assert.equal((await rpc(w, { session, body: list })).status, 404);
});
test('MCP: a client that accepts only an event stream gets one SSE message', async () => {
  const w = await world();
  const res = await rpc(w, { accept: 'text/event-stream', body: list });
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const [event] = parseSSE(await res.text()).events;
  assert.equal(event.type, 'message');
  assert.ok(event.data.result.tools.length >= 8);
  assert.match((await rpc(w, { body: list })).headers.get('content-type'), /^application\/json/);
});
test('the allergy words people use reach the right tag', async () => {
  const w = await world();
  const blocked = async (word, city, tag) => {
    const u = await w.make({ allergens: [word], city });
    const dish = seed.dishes.find(
      (d) =>
        d.allergens.includes(tag) &&
        seed.restaurants.find((r) => r.id === d.restaurantId && r.isOpen && r.city === city),
    );
    return (await w.shop.addToCart(u.userId, dish.id, 1)).code;
  };
  for (const word of ['cashew', 'cashews', 'kaju'])
    assert.equal(await blocked(word, 'Mumbai', 'tree_nut'), 'ALLERGEN_CONFLICT');
  for (const word of ['prawn', 'prawns', 'shrimp', 'shrimps'])
    assert.equal(await blocked(word, 'Chennai', 'shellfish'), 'ALLERGEN_CONFLICT');
});
