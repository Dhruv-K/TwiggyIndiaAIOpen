/** Twiggy Commerce API: plain REST over the same `Commerce` class the MCP tools use, so the same rules apply.
 *  Every route needs `Authorization: Bearer <token>` except signup and login. */
import { uncheckedNote } from '../domain/auth.js';
import { RateLimiter } from '../mcp/server.js';
import { streamOrder } from './orderStream.js';

const MAX_BODY = 8192;
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });

/** Service error code -> HTTP status. Anything not listed is a rule the request broke: 422. */
const STATUS = {
  RESTAURANT_NOT_FOUND: 404,
  DISH_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  NOT_IN_CART: 404,
  INVALID_FILTER: 400,
  INVALID_ARGUMENT: 400,
  INVALID_QUANTITY: 400,
  CART_EMPTY: 409,
  CART_CHANGED: 409,
  CONFIRMATION_INVALID: 409,
  CONFIRMATION_USED: 409,
  CONFIRMATION_SUPERSEDED: 409,
  CONFIRMATION_EXPIRED: 409,
  CANNOT_CANCEL: 409,
  MIXED_RESTAURANTS: 409,
  CART_NOT_EMPTY: 409,
  NEEDS_USER_APPROVAL: 409,
  ACK_TOO_FAST: 409,
};
function reply(r, okStatus = 200) {
  const { ok, ...body } = r;
  if (ok) return json(okStatus, body);
  const { code, hint, ...details } = body;
  return json(STATUS[code] ?? 422, { error: code, message: hint, ...details });
}
const profileView = (u) => ({
  id: u.id,
  email: u.email,
  diet: u.diet,
  allergens: u.allergens,
  city: u.city,
  budget: u.budget,
  address: u.address,
});

/** "300" -> 300. An unreadable number becomes NaN, which the service rejects instead of ignoring the filter. */
const num = (q, key) => (q.has(key) ? Number(q.get(key) || NaN) : undefined);
const searchFilters = (q) => ({
  cuisine: q.get('cuisine') ?? undefined,
  query: q.get('query') ?? undefined,
  veg: q.has('veg_only') ? q.get('veg_only') === 'true' : undefined,
  maxPrice: num(q, 'max_price'),
  minRating: num(q, 'min_rating'),
  maxEta: num(q, 'max_eta_minutes'),
  spiceMin: num(q, 'min_spice'),
  spiceMax: num(q, 'max_spice'),
  sortBy: q.get('sort_by') ?? undefined,
  restaurantId: q.get('restaurant_id')?.toUpperCase(),
  city: q.get('city') ?? undefined,
  limit: num(q, 'limit'),
});

export function createRestHandler({
  auth,
  shop,
  rate = new RateLimiter(120, 60_000),
  authRate = new RateLimiter(20, 60_000),
  stream = {},
}) {
  /** [method, path pattern, handler]. `:name` matches one path segment. */
  const routes = [
    ['GET', '/api/profile', ({ user }) => json(200, profileView(user))],
    [
      'PATCH',
      '/api/profile',
      async ({ user, body }) => {
        const r = await auth.updateProfile(user.id, body);
        return r.ok
          ? json(200, profileView(r.user))
          : json(400, { error: 'INVALID_PROFILE', details: r.errors });
      },
    ],
    [
      'GET',
      '/api/restaurants',
      async ({ user, query }) => reply(await shop.searchRestaurants(user.id, searchFilters(query))),
    ],
    [
      'GET',
      '/api/restaurants/:id/menu',
      async ({ user, params }) => reply(await shop.getMenu(user.id, params.id)),
    ],
    ['GET', '/api/cart', async ({ user }) => reply(await shop.viewCart(user.id))],
    ['DELETE', '/api/cart', async ({ user }) => reply(await shop.clearCart(user.id))],
    [
      'POST',
      '/api/cart/items',
      async ({ user, body }) =>
        reply(await shop.addToCart(user.id, body.dish_id, body.quantity ?? 1, body.restaurant_id)),
    ],
    [
      'PATCH',
      '/api/cart/items/:id',
      async ({ user, params, body }) =>
        reply(await shop.setQuantity(user.id, params.id.toUpperCase(), body.quantity)),
    ],
    [
      'POST',
      '/api/orders/preview',
      async ({ user, body }) =>
        reply(
          await shop.previewOrder(user.id, { budgetLimit: body.budget_limit, maxEta: body.max_eta_minutes }),
        ),
    ],
    [
      'POST',
      '/api/orders',
      async ({ user, body }) =>
        reply(
          await shop.placeOrder(user.id, {
            confirmationId: body.confirmation_id,
            ack: { challenge: body.approval_challenge },
          }),
          201,
        ),
    ],
    ['GET', '/api/suggestions', async ({ user }) => reply(await shop.suggestions(user.id))],
    [
      'POST',
      '/api/orders/:id/reorder',
      async ({ user, params, body }) =>
        reply(
          await shop.reorder(user.id, {
            orderId: Number(params.id),
            replaceCart: body.replace_cart === true,
          }),
        ),
    ],
    ['GET', '/api/orders', async ({ user }) => reply(await shop.listOrders(user.id))],
    [
      'GET',
      '/api/orders/:id',
      async ({ user, params }) => reply(await shop.trackOrder(user.id, Number(params.id))),
    ],
    [
      'GET',
      '/api/orders/:id/stream',
      ({ user, params }) => streamOrder(shop, user.id, Number(params.id), stream),
    ],
    [
      'POST',
      '/api/orders/:id/cancel',
      async ({ user, params }) => reply(await shop.cancelOrder(user.id, Number(params.id))),
    ],
  ].map(([method, pattern, run]) => ({
    method,
    run,
    regex: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[A-Za-z0-9_-]+)')}$`),
  }));

  return async function handle(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');

    let body = {};
    if (req.method === 'POST' || req.method === 'PATCH') {
      const text = await req.text();
      if (text.length > MAX_BODY) return json(413, { error: 'BODY_TOO_LARGE' });
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        return json(400, { error: 'INVALID_JSON' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return json(400, { error: 'INVALID_JSON' });
    }

    if (path === '/api/auth/signup' || path === '/api/auth/login') {
      if (req.method !== 'POST') return json(405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
      const ip = (req.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
      if (!(await authRate.hit(`auth:${ip}`))) return json(429, { error: 'RATE_LIMITED' });
      const { email, password, ...profile } = body;
      const signup = path.endsWith('signup');
      const r = signup
        ? await auth.signup(email, password, profile)
        : await auth.login(email, password, { ip });
      if (!r.ok) return json(r.status ?? 400, { error: 'AUTH_FAILED', details: r.errors });
      const warnings = r.unknownAllergens?.length ? { warnings: [uncheckedNote(r.unknownAllergens)] } : {};
      return json(signup ? 201 : 200, { token: r.token, ...warnings });
    }

    const user = await auth.authenticate(req.headers.get('authorization'));
    if (!user) return json(401, { error: 'UNAUTHORIZED' }, { 'www-authenticate': 'Bearer realm="twiggy"' });
    if (!(await rate.hit(`rest:${user.id}`))) return json(429, { error: 'RATE_LIMITED' });

    const matches = routes.map((r) => ({ r, m: r.regex.exec(path) })).filter((x) => x.m);
    if (!matches.length) return json(404, { error: 'NOT_FOUND' });
    const hit = matches.find((x) => x.r.method === req.method);
    if (!hit)
      return json(405, { error: 'METHOD_NOT_ALLOWED' }, { allow: matches.map((x) => x.r.method).join(', ') });
    return hit.r.run({ user, body, query: url.searchParams, params: hit.m.groups ?? {} });
  };
}
