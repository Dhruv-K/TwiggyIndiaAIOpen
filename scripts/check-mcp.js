// npm run check:mcp -- https://your-app.vercel.app
// Talks to a running server like an outside MCP client and checks the contract. It imports nothing from the app.
const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/+$/, '');
const results = [];
const check = (name, ok, seen = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${seen === '' ? '' : `  (${seen})`}`);
};
const newToken = async (profile) => {
  const res = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(profile),
  });
  return (await res.json()).token;
};
function client(token) {
  const c = { session: undefined };
  c.http = (method, body, extra = {}) =>
    fetch(`${base}/mcp`, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(c.session ? { 'mcp-session-id': c.session } : {}),
        ...extra,
      },
      body: body && JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
    });
  c.tool = async (name, args = {}) => {
    const { result, error } = await (
      await c.http('POST', { method: 'tools/call', params: { name, arguments: args } })
    ).json();
    if (error) return { error_code: error.message };
    return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
  };
  return c;
}
const init = (protocolVersion) => ({
  method: 'initialize',
  params: { protocolVersion, capabilities: {}, clientInfo: { name: 'check', version: '1' } },
});

const health = await (await fetch(`${base}/health`)).json();
check('health is ok', health.status === 'ok', JSON.stringify(health));
check('no token is refused', (await client().http('POST', { method: 'tools/list' })).status === 401);

const profile = { diet: 'nonveg', allergens: ['peanuts'], city: 'Hyderabad', budget: 500 };
const token = await newToken(profile);
check('test token is issued', Boolean(token));
const me = client(token);
const other = client(await newToken({ ...profile, allergens: [] }));

const hello = await me.http('POST', init('2025-06-18'));
me.session = hello.headers.get('mcp-session-id');
check(
  'initialize returns the version and a session',
  (await hello.json()).result.protocolVersion === '2025-06-18' && me.session,
);
const old = await (await client(token).http('POST', init('1999-01-01'))).json();
check(
  'unknown version falls back to a supported one',
  /^20\d\d-/.test(old.result.protocolVersion),
  old.result.protocolVersion,
);
const sse = await me.http('POST', { method: 'tools/list' }, { accept: 'text/event-stream' });
check(
  'an event-stream client gets SSE',
  /event-stream/.test(sse.headers.get('content-type')) &&
    (await sse.text()).startsWith('event: message\ndata: {'),
);

const { tools } = (await (await me.http('POST', { method: 'tools/list' })).json()).result;
const required = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];
check(
  'the eight required tools exist',
  required.every((n) => tools.some((t) => t.name === n)),
  `${tools.length} tools`,
);
check(
  'every tool has input and output schemas',
  tools.every((t) => t.inputSchema?.type === 'object' && t.outputSchema?.type === 'object'),
);

const found = await me.tool('search_restaurants', { query: 'egg biryani', sort_by: 'price' });
const dish = found.restaurants[0].matching_dishes[0];
check('search finds a dish', Boolean(dish.id), `${dish.id} ₹${dish.price}`);
const menu = await me.tool('get_menu', { restaurant_id: found.restaurants[0].id });
check('menu has 25 dishes', menu.items.length === 25);
const peanut = await client(await newToken({ ...profile, city: 'Bengaluru' })).tool('add_to_cart', {
  dish_id: 'D0756',
});
check('"peanuts" blocks a peanut dish', peanut.error_code === 'ALLERGEN_CONFLICT', peanut.error_code);

check('add to cart', (await me.tool('add_to_cart', { dish_id: dish.id })).items?.length === 1);
check('view cart', (await me.tool('view_cart')).total === dish.price);
check('place without a confirmation is refused', Boolean((await me.tool('place_order')).error_code));
check(
  'place with an invented confirmation is refused',
  Boolean((await me.tool('place_order', { confirmation_id: 'cf_made_up' })).error_code),
);
const first = await me.tool('preview_order');
check('preview returns a confirmation', Boolean(first.confirmation_id));
await other.tool('add_to_cart', { dish_id: dish.id });
check(
  "another user's confirmation is refused",
  Boolean((await other.tool('place_order', { confirmation_id: first.confirmation_id })).error_code),
);
await me.tool('add_to_cart', { dish_id: dish.id });
check(
  'a cart changed after the preview is refused',
  (await me.tool('place_order', { confirmation_id: first.confirmation_id })).error_code === 'CART_CHANGED',
);
await me.tool('add_to_cart', { dish_id: dish.id, quantity: 1, mode: 'set' });
const { confirmation_id } = await me.tool('preview_order');
const racing = await Promise.all(
  Array.from({ length: 5 }, () => me.tool('place_order', { confirmation_id })),
);
const placed = racing.find((r) => r.order_id);
check(
  'five parallel calls make one order',
  placed && new Set(racing.map((r) => r.order_id).filter(Boolean)).size === 1,
  `#${placed?.order_id}`,
);
check('track the order', (await me.tool('track_order', { order_id: placed.order_id })).status === 'PLACED');
check(
  "another user's order is hidden",
  (await other.tool('track_order', { order_id: placed.order_id })).error_code === 'ORDER_NOT_FOUND',
);
check(
  'cancel the order',
  (await me.tool('cancel_order', { order_id: placed.order_id })).status === 'CANCELLED',
);

const stolen = client(await newToken(profile));
stolen.session = me.session;
check(
  "another user's session is refused",
  (await stolen.http('POST', { method: 'tools/list' })).status === 403,
);
check('DELETE closes the session', (await me.http('DELETE')).status === 204);
check('a closed session is refused', (await me.http('POST', { method: 'tools/list' })).status === 404);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed against ${base}`);
process.exit(passed === results.length ? 0 : 1);
