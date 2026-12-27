// Features added after the first release: finer search, repeat orders, allergies said in chat, live tracking, languages.
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { createMcpHandler } from '../src/mcp/server.js';
import { GenieService } from '../src/agent/session.js';
import { createRestHandler } from '../src/api/rest.js';
import { buildLexicon, needsClarification } from '../src/agent/clarify.js';
import { ConfirmGate, isAffirmative } from '../src/agent/gate.js';
import { ScriptedLLM } from '../src/agent/llm.js';
import { parseSSE } from '../public/sse.js';
import { spoken } from '../public/voice.js';

const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const lexicon = buildLexicon(seed);
const SID = 'sess_features_1';

async function world(profile = {}) {
  const repo = new MemoryRepo(structuredClone(seed));
  const w = { now: new Date('2026-12-27T14:00:00Z') };
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => w.now });
  const mcp = createMcpHandler({ auth, shop });
  const llm = new ScriptedLLM([]);
  const genie = new GenieService({ repo, shop, mcpHandler: mcp, llmFactory: () => llm, lexicon });
  const rest = createRestHandler({ auth, shop, stream: { everyMs: 5, maxMs: 400 } });
  const { token, userId } = await auth.createEvalUser({
    diet: 'nonveg',
    allergens: [],
    city: 'Hyderabad',
    budget: 900,
    ...profile,
  });
  const tool = async (name, args = {}) => {
    const res = await mcp(
      new Request('http://x/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      }),
    );
    const { result } = await res.json();
    return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
  };
  const say = async (text) => {
    const events = [];
    await genie.message(await repo.getUser(userId), token, SID, text, (e) => events.push(e));
    return events;
  };
  const get = (path) =>
    rest(new Request(`http://x${path}`, { headers: { authorization: `Bearer ${token}` } }));
  const order = async (dish, qty = 1) => {
    await shop.addToCart(userId, dish, qty);
    const p = await shop.previewOrder(userId, {});
    return shop.placeOrder(userId, { confirmationId: p.confirmation_id });
  };
  return Object.assign(w, { order, repo, auth, shop, llm, token, userId, tool, say, get });
}
const call = (name, args = {}) => ({ id: `c${Math.random()}`, name, argsRaw: JSON.stringify(args) });
const dishes = (r) => r.restaurants.flatMap((x) => x.matching_dishes);
const textOf = (events) => events.find((e) => e.type === 'text')?.text;

test('search: max_spice, sort_by, and cuisine in singular or plural', async () => {
  const w = await world({ city: 'Bengaluru' });
  const mild = dishes(await w.tool('search_restaurants', { max_spice: 1 }));
  assert.ok(mild.length && mild.every((d) => d.spice_level <= 1));
  const cheap = (await w.tool('search_restaurants', { cuisine: 'dessert', sort_by: 'price' })).restaurants;
  const prices = cheap.map((r) => r.matching_dishes[0].price);
  assert.ok(prices.length > 1);
  assert.deepEqual(
    prices,
    prices.toSorted((a, b) => a - b),
  );
  const fast = (await w.tool('search_restaurants', { sort_by: 'eta' })).restaurants;
  const etas = fast.map((r) => r.matching_dishes[0].eta_minutes);
  assert.deepEqual(
    etas,
    etas.toSorted((a, b) => a - b),
  );
  assert.equal((await w.tool('search_restaurants', { sort_by: 'magic' })).error_code, 'INVALID_ARGUMENTS');
});
test('search: a dish name beats a restaurant name, and a restaurant can still be found', async () => {
  const w = await world();
  for (const d of dishes(await w.tool('search_restaurants', { query: 'chicken biryani' })))
    assert.match(d.name, /Chicken Biryani/);
  const { restaurants } = await w.tool('search_restaurants', { query: 'Biryani Hub 70' });
  assert.deepEqual(
    restaurants.map((r) => r.id),
    ['R070'],
  );
});
test('search: an empty result says why', async () => {
  const allergic = await world({ city: 'Chennai', allergens: ['shellfish'] });
  assert.match(
    (await allergic.tool('search_restaurants', { query: 'prawn curry' })).note,
    /contains shellfish/,
  );
  const w = await world({ city: 'Bengaluru' });
  assert.match((await w.tool('search_restaurants', { query: 'dosa', max_price: 5 })).note, /none within/);
  assert.match((await w.tool('search_restaurants', { query: 'sushi' })).note, /No dish or restaurant/);
});
test('search: city is optional, accepts another spelling, and never leaves the user city', async () => {
  const w = await world({ city: 'Bengaluru' });
  assert.ok((await w.tool('search_restaurants', { city: 'Bangalore' })).restaurants.length);
  assert.equal((await w.tool('search_restaurants', { city: 'Mumbai' })).error_code, 'OUT_OF_CITY');
});
test('the empty-search note reaches the model', async () => {
  const w = await world({ city: 'Chennai', allergens: ['shellfish'] });
  w.llm.steps.push({ toolCalls: [call('search_restaurants', { query: 'prawn curry' })] }, ({ messages }) => {
    assert.match(messages.at(-1).content, /contains shellfish/);
    return { text: 'Not safe for you.' };
  });
  await w.say('I want prawn curry');
});
test('add_to_cart refuses a dish from another restaurant when restaurant_id is given', async () => {
  const w = await world({ city: 'Bengaluru' });
  const ok = await w.tool('add_to_cart', { dish_id: 'D0001', restaurant_id: 'R001' });
  assert.equal(ok.items.length, 1);
  const bad = await w.tool('add_to_cart', { dish_id: 'D0001', restaurant_id: 'R002' });
  assert.equal(bad.error_code, 'DISH_NOT_FOUND');
});

test('add_allergy only adds, takes effect at once, and blocks a cart that became unsafe', async () => {
  const w = await world({ city: 'Bengaluru', allergens: ['peanut'] });
  const { restaurants } = await w.tool('search_restaurants', { query: 'gulab jamun' });
  const dish = restaurants[0].matching_dishes[0];
  assert.ok(dish.allergens.includes('dairy'));
  await w.tool('add_to_cart', { dish_id: dish.id });
  const { confirmation_id } = await w.tool('preview_order');
  const saved = await w.tool('add_allergy', { allergens: ['milk'] });
  assert.deepEqual([saved.allergens, saved.added], [['peanut', 'dairy'], ['dairy']]);
  assert.ok((await w.tool('place_order', { confirmation_id })).error_code);
  assert.equal((await w.tool('preview_order')).error_code, 'ALLERGEN_CONFLICT');
  assert.equal((await w.shop.listOrders(w.userId)).orders.length, 0);
});
test('an allergy without a data tag blocks dishes with that name and says what it cannot check', async () => {
  const w = await world({ city: 'Chennai' });
  assert.ok((await w.tool('search_restaurants', { query: 'fish fry' })).restaurants.length);
  assert.match((await w.tool('add_allergy', { allergens: ['fish'] })).note, /no ingredient data for: fish/);
  assert.equal((await w.tool('search_restaurants', { query: 'fish fry' })).restaurants.length, 0);
});
test('Genie saves only an allergy that the user named', () => {
  const g = new ConfirmGate();
  g.onUserMessage('something spicy, no peanuts please');
  assert.equal(g.check('add_allergy', { allergens: ['peanut'] }).allowed, true);
  assert.equal(g.check('add_allergy', { allergens: ['peanut', 'dairy'] }).allowed, false);
  g.onUserMessage('mujhe moongphali se allergy hai');
  assert.equal(g.check('add_allergy', { allergens: ['peanut'] }).allowed, true);
  g.onUserMessage('allergic to fish');
  assert.equal(g.check('add_allergy', { allergens: ['fish'] }).allowed, true);
});

test('past dishes and ids are in the context of the model', async () => {
  const w = await world();
  await w.order('D1881', 2);
  let system;
  const chat = w.llm.chat.bind(w.llm);
  w.llm.chat = (input) => ((system = input.system), chat(input));
  w.llm.steps.push({ text: 'Hello again!' });
  await w.say('what did I like last time?');
  assert.match(system, /Past order #1 .*2 x Egg Biryani \(Combo\) \[D1881\]/);
  assert.equal((await w.tool('list_orders', { limit: 5 })).orders[0].items[0].dishId, 'D1881');
});
test('list_orders shows only the orders of the caller', async () => {
  const w = await world();
  const other = await w.auth.createEvalUser({
    diet: 'nonveg',
    allergens: [],
    city: 'Hyderabad',
    budget: 900,
  });
  await w.shop.addToCart(other.userId, 'D1881', 1);
  const p = await w.shop.previewOrder(other.userId, {});
  await w.shop.placeOrder(other.userId, { confirmationId: p.confirmation_id });
  assert.deepEqual((await w.tool('list_orders')).orders, []);
});

test('a "yes" after more browsing needs a new preview', () => {
  const g = new ConfirmGate();
  const preview = (id) => g.onToolResult('preview_order', {}, { data: { confirmation_id: id } });
  preview('cf_1');
  g.onTurnEnd();
  g.onUserMessage('what desserts are there?');
  g.onToolResult('search_restaurants', {}, { data: { restaurants: [] } });
  g.onTurnEnd();
  g.onUserMessage('yes');
  assert.match(g.check('place_order', { confirmation_id: 'cf_1' }).message, /browsing/);
  preview('cf_2');
  g.onTurnEnd();
  g.onUserMessage('yes');
  assert.equal(g.check('place_order', { confirmation_id: 'cf_2' }).allowed, true);
});
test('one cancel request covers one order', () => {
  const g = new ConfirmGate();
  g.onUserMessage('cancel my order');
  g.onToolResult('cancel_order', { order_id: 1 }, { data: {} });
  assert.equal(g.check('cancel_order', { order_id: 2 }).allowed, false);
});
test('confirmation words: natural go-aheads count, questions and conditions do not', () => {
  for (const t of ['yes', 'do it', 'place the order', 'haan kar do', 'kardo', 'कर दो', 'हाँ'])
    assert.equal(isAffirmative(t), true, t);
  for (const t of [
    'is it ok',
    'ok?',
    "don't do it",
    'mat kar do',
    'do it later',
    'place it and add naan',
    'order',
  ])
    assert.equal(isAffirmative(t), false, t);
});
test('a true sentence about an older order is not flagged; a false one with a cart waiting is', async () => {
  const w = await world();
  await w.shop.addToCart(w.userId, 'D1881', 1);
  const p = await w.shop.previewOrder(w.userId, {});
  await w.shop.placeOrder(w.userId, { confirmationId: p.confirmation_id });
  w.llm.steps.push({ toolCalls: [call('list_orders')] }, { text: 'Your order is placed.' });
  assert.doesNotMatch(textOf(await w.say('where is my order')), /Nothing has been ordered/);
  await w.shop.addToCart(w.userId, 'D1881', 1);
  w.llm.steps.push({ text: 'Your order is placed.' });
  assert.match(textOf(await w.say('thanks')), /Nothing has been ordered/);
});

test('the clarifying question is asked in the language of the user', () => {
  const ask = (text, extra = {}) => needsClarification({ text, cartEmpty: true, lexicon, ...extra });
  assert.match(ask('something nice'), /in the mood/);
  assert.match(ask('kuch accha khilao'), /Aaj kya mood/);
  assert.match(ask('कुछ अच्छा खिलाओ'), /आज क्या मन/);
  assert.equal(ask('kuch teekha khilao, ₹250 ke andar'), null);
  assert.match(ask('same again'), /cart is empty/);
  assert.equal(ask('same again', { hasOrders: true }), null);
  assert.equal(ask('suggest something'), null);
});
test('speech reads rupees as words and skips symbols', () => {
  assert.equal(spoken('**Total ₹1,250** ✅').trim(), 'Total 1,250 rupees');
});

test('order stream: pushes each status once and ends when delivered', async () => {
  const w = await world();
  await w.shop.addToCart(w.userId, 'D1881', 1);
  const p = await w.shop.previewOrder(w.userId, {});
  const { order_id } = await w.shop.placeOrder(w.userId, { confirmationId: p.confirmation_id });
  const res = await w.get(`/api/orders/${order_id}/stream`);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const decoder = new TextDecoder();
  const seen = [];
  for await (const chunk of res.body) {
    for (const e of parseSSE(decoder.decode(chunk)).events)
      seen.push(e.type === 'status' ? e.data.status : e.type);
    w.now = new Date(+w.now + 60_000); // one simulated minute per event
  }
  assert.deepEqual(seen.slice(0, 3), ['PLACED', 'ACCEPTED', 'PREPARING']);
  assert.equal(new Set(seen).size, seen.length);
  assert.ok(['DELIVERED', 'reconnect'].includes(seen.at(-1)));
});
test('order stream: asks for a reconnect before the function limit, and hides orders of others', async () => {
  const w = await world();
  await w.shop.addToCart(w.userId, 'D1881', 1);
  const p = await w.shop.previewOrder(w.userId, {});
  const { order_id } = await w.shop.placeOrder(w.userId, { confirmationId: p.confirmation_id });
  const text = await (await w.get(`/api/orders/${order_id}/stream`)).text();
  assert.match(text, /^event: status[\s\S]*event: reconnect/);
  assert.equal((await w.get('/api/orders/999/stream')).status, 404);
});
