import * as G from './guards.js';
import { buildIdeas } from './ideas.js';
import { etaMinutes } from './eta.js';
import { issueConfirmation, checkConfirmation } from './confirmation.js';
import { statusAt, canCancel } from './lifecycle.js';

const fail = (code, hint, extra = {}) => ({ ok: false, code, hint, ...extra });
const pos = (o) => ({ lat: o.lat, lng: o.lng });
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Best first, for dishes in a restaurant and for restaurants by their best dish. */
const SORTS = {
  rating: (a, b) => b.rating - a.rating,
  price: (a, b) => a.price - b.price || b.rating - a.rating,
  eta: (a, b) => a.eta_minutes - b.eta_minutes || b.rating - a.rating,
};
export const SORT_NAMES = Object.keys(SORTS);
function emptyNote({ limits, closed, unsafe }, city) {
  if (limits)
    return 'Matching dishes exist, but none within these price, rating, spice or time limits. Loosen one.';
  if (closed) return 'Only restaurants that are closed now have this. Offer another dish or cuisine.';
  if (unsafe) return `Not possible for this user: ${unsafe} Offer another dish.`;
  return `No dish or restaurant like this in ${city}. Offer another dish or cuisine.`;
}
/** "Dessert" and "desserts" are the same cuisine. */
const singular = (s) => String(s).trim().toLowerCase().replace(/s$/, '');

/** Diet and filler words are dropped: diet is applied from the profile, and no dish is named "jain" or "light". */
const NOT_DISH_WORDS = new Set(
  'jain veg vegetarian vegan nonveg eggetarian light healthy food dish dishes meal lunch dinner something'.split(
    ' ',
  ),
);
const searchWords = (query) =>
  String(query ?? '')
    .toLowerCase()
    .slice(0, 60)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w && !NOT_DISH_WORDS.has(w));

/** All business logic. Routes, MCP tools and the agent are thin wrappers. `now` is server-controlled. */
export class Commerce {
  constructor(repo, { now = () => new Date(), simSpeed = 1 } = {}) {
    this.repo = repo;
    this.now = now;
    this.simSpeed = simSpeed;
  }
  async #user(userId) {
    const u = await this.repo.getUser(userId);
    if (!u) throw new Error('NO_USER');
    return u;
  }
  async #cartItems(userId) {
    const out = [];
    for (const l of await this.repo.getCart(userId)) {
      const dish = await this.repo.getDish(l.dishId);
      if (dish) out.push({ dish, qty: l.qty });
    }
    return out;
  }
  #eta(items, rest, user) {
    return etaMinutes(
      items.map((c) => c.dish.prepMinutes),
      pos(rest),
      pos(user),
    );
  }

  /** A filter that is present but malformed is an ERROR, never silently dropped (that would widen results). */
  #validateFilters(f) {
    const bad = [];
    if (f.maxPrice !== undefined && !num(f.maxPrice, 1, 100000)) bad.push('maxPrice');
    if (f.minRating !== undefined && !num(f.minRating, 0, 5)) bad.push('minRating');
    if (f.maxEta !== undefined && !num(f.maxEta, 1, 600)) bad.push('maxEta');
    if (f.spiceMin !== undefined && !(Number.isInteger(f.spiceMin) && f.spiceMin >= 0 && f.spiceMin <= 5))
      bad.push('spiceMin');
    if (f.spiceMax !== undefined && !(Number.isInteger(f.spiceMax) && f.spiceMax >= 0 && f.spiceMax <= 5))
      bad.push('spiceMax');
    if (f.sortBy !== undefined && !Object.hasOwn(SORTS, f.sortBy)) bad.push('sortBy');
    if (f.limit !== undefined && !(Number.isInteger(f.limit) && f.limit >= 1 && f.limit <= 20))
      bad.push('limit');
    if (f.veg !== undefined && typeof f.veg !== 'boolean') bad.push('veg');
    if (f.cuisine !== undefined && typeof f.cuisine !== 'string') bad.push('cuisine');
    if (f.query !== undefined && typeof f.query !== 'string') bad.push('query');
    return bad;
  }

  async searchRestaurants(userId, f = {}) {
    const user = await this.#user(userId);
    const bad = this.#validateFilters(f);
    if (bad.length) return fail('INVALID_FILTER', `Invalid filter value(s): ${bad.join(', ')}.`);
    if (f.city !== undefined && !G.sameCity(f.city, user.city))
      return fail('OUT_OF_CITY', `You can only order in ${user.city}. Change the city in the profile first.`);
    const byBest = SORTS[f.sortBy ?? 'rating'];
    const limit = f.limit ?? 8,
      words = searchWords(f.query);
    const hits = [];
    const why = {}; // why matching dishes were left out, for an honest answer when nothing is left
    for (const r of await this.repo.listRestaurants()) {
      if (G.normCity(r.city) !== G.normCity(user.city)) continue;
      if (f.restaurantId && f.restaurantId !== r.id) continue;
      if (f.cuisine && singular(f.cuisine) !== singular(r.cuisine)) continue;
      for (const d of await this.repo.dishesOf(r.id)) {
        const dishText = `${d.name} ${r.cuisine}`.toLowerCase();
        const allText = `${dishText} ${r.name.toLowerCase()}`;
        if (!words.every((w) => allText.includes(w))) continue;
        if (f.veg === true && d.vegType !== 'veg') continue;
        const safe = G.checkDish(user, d);
        if (!safe.ok) {
          why.unsafe ??= safe.hint;
          continue;
        }
        if (r.isOpen !== true) {
          why.closed = true;
          continue;
        }
        const eta = this.#eta([{ dish: d }], r, user);
        const withinLimits =
          r.rating >= (f.minRating ?? 0) &&
          d.price <= (f.maxPrice ?? Infinity) &&
          d.spice >= (f.spiceMin ?? 0) &&
          d.spice <= (f.spiceMax ?? Infinity) &&
          eta <= (f.maxEta ?? Infinity);
        if (!withinLimits) why.limits = true;
        else
          hits.push({
            restaurant: r,
            dish: { ...G.toPublicDish(d), eta_minutes: eta },
            byDish: words.every((w) => dishText.includes(w)),
          });
      }
    }
    // "chicken biryani" must not return a chicken salad from "Biryani Hub": restaurant names count only if no dish fits.
    const best = hits.some((h) => h.byDish) ? hits.filter((h) => h.byDish) : hits;
    const byRestaurant = Map.groupBy(best, (h) => h.restaurant);
    const out = [...byRestaurant].map(([r, list]) => {
      const dishes = list.map((h) => h.dish).sort(byBest);
      return {
        restaurant: {
          ...G.toPublicRestaurant(r),
          matching_dish_count: dishes.length,
          matching_dishes: dishes.slice(0, 3),
        },
        best: { ...dishes[0], rating: f.sortBy ? dishes[0].rating : r.rating },
      };
    });
    out.sort((a, b) => byBest(a.best, b.best));
    if (out.length) return { ok: true, restaurants: out.slice(0, limit).map((x) => x.restaurant) };
    // Nothing matched: tell the model what does exist, so it can offer a real alternative.
    const open = (await this.repo.listRestaurants()).filter(
      (r) => r.isOpen === true && G.normCity(r.city) === G.normCity(user.city),
    );
    return {
      ok: true,
      restaurants: [],
      note: emptyNote(why, user.city),
      cuisines_in_city: [...new Set(open.map((r) => r.cuisine))].sort(),
    };
  }

  async getMenu(userId, restaurantId) {
    const user = await this.#user(userId);
    const r =
      typeof restaurantId === 'string'
        ? await this.repo.getRestaurant(restaurantId.trim().toUpperCase())
        : undefined;
    if (!r) return fail('RESTAURANT_NOT_FOUND', 'Unknown restaurant id.');
    const items = (await this.repo.dishesOf(r.id)).map((d) => {
      const c = G.checkAddToCart(user, d, r, 1);
      return {
        ...G.toPublicDish(d),
        orderable: c.ok,
        blocked_reason: c.ok ? null : c.code,
        eta_minutes: this.#eta([{ dish: d }], r, user),
      };
    });
    return { ok: true, restaurant: G.toPublicRestaurant(r), items };
  }

  /** `restaurantId` is optional. If given, it must match the dish, which catches a mixed-up id. */
  async addToCart(userId, dishId, qty = 1, restaurantId) {
    return this.repo.withUserLock(userId, async () => {
      const user = await this.#user(userId);
      const dish =
        typeof dishId === 'string' ? await this.repo.getDish(dishId.trim().toUpperCase()) : undefined;
      if (!dish) return fail('DISH_NOT_FOUND', 'Unknown dish id.');
      if (restaurantId !== undefined && String(restaurantId).trim().toUpperCase() !== dish.restaurantId)
        return fail('DISH_NOT_FOUND', "That dish is not on that restaurant's menu.");
      const rest = await this.repo.getRestaurant(dish.restaurantId);
      const items = await this.#cartItems(userId);
      if (!Number.isInteger(qty) || qty < 1)
        return fail('INVALID_QUANTITY', 'Quantity must be a positive integer.');
      const existing = items.find((c) => c.dish.id === dish.id);
      const newQty = (existing?.qty ?? 0) + qty;
      const c = G.checkAddToCart(user, dish, rest, newQty, items);
      if (!c.ok) return c;
      await this.repo.setCart(
        userId,
        items
          .filter((x) => x.dish.id !== dish.id)
          .map((x) => ({ dishId: x.dish.id, qty: x.qty }))
          .concat({ dishId: dish.id, qty: newQty }),
      );
      return this.#viewCart(userId);
    });
  }
  /** "make it two": absolute quantity; 0 removes the line. */
  async setQuantity(userId, dishId, qty) {
    return this.repo.withUserLock(userId, async () => {
      const user = await this.#user(userId),
        items = await this.#cartItems(userId);
      const line = items.find((c) => c.dish.id === dishId);
      if (!line) return fail('NOT_IN_CART', 'That dish is not in the cart.');
      if (qty === 0) {
        await this.repo.setCart(
          userId,
          items.filter((c) => c !== line).map((c) => ({ dishId: c.dish.id, qty: c.qty })),
        );
        return this.#viewCart(userId);
      }
      const c = G.checkAddToCart(
        user,
        line.dish,
        await this.repo.getRestaurant(line.dish.restaurantId),
        qty,
        items,
      );
      if (!c.ok) return c;
      await this.repo.setCart(
        userId,
        items.map((x) => ({ dishId: x.dish.id, qty: x === line ? qty : x.qty })),
      );
      return this.#viewCart(userId);
    });
  }
  async clearCart(userId) {
    return this.repo.withUserLock(userId, async () => {
      await this.repo.setCart(userId, []);
      return this.#viewCart(userId);
    });
  }
  async viewCart(userId) {
    return this.#viewCart(userId);
  }

  async #viewCart(userId, budgetLimit) {
    const user = await this.#user(userId),
      items = await this.#cartItems(userId);
    if (!items.length) return { ok: true, empty: true, items: [], total: 0 };
    const rest = await this.repo.getRestaurant(items[0].dish.restaurantId);
    const a = G.assessTotal(user, G.cartTotal(items), budgetLimit);
    return {
      ok: true,
      empty: false,
      restaurant: G.toPublicRestaurant(rest),
      items: items.map((c) => ({
        dish_id: c.dish.id,
        name: G.cleanText(c.dish.name),
        qty: c.qty,
        unit_price: c.dish.price,
        line_total: c.dish.price * c.qty,
      })),
      total: a.total,
      budget: a.budget,
      over_budget: a.overBudget,
      needs_user_approval: a.overBudget || a.needsReconfirm,
      eta_minutes: this.#eta(items, rest, user),
      delivery_address: G.cleanText(user.address, 200),
    };
  }

  async previewOrder(userId, { budgetLimit, maxEta } = {}) {
    if (maxEta !== undefined && !(Number.isInteger(maxEta) && maxEta >= 1 && maxEta <= 600))
      return fail('INVALID_ARGUMENT', 'max_eta_minutes must be an integer 1-600.');
    if (budgetLimit !== undefined && !(Number.isInteger(budgetLimit) && budgetLimit > 0))
      return fail('INVALID_ARGUMENT', 'budget_limit must be a positive integer.');
    return this.repo.withUserLock(userId, async () => {
      const user = await this.#user(userId),
        items = await this.#cartItems(userId);
      if (!items.length) return fail('CART_EMPTY', 'Cart is empty.');
      if (!user.address) return fail('ADDRESS_REQUIRED', 'Set a delivery address in the profile first.');
      const rest = await this.repo.getRestaurant(items[0].dish.restaurantId);
      const rv = G.revalidateCart(user, items, rest);
      if (!rv.ok) return rv;
      const eta = this.#eta(items, rest, user);
      if (maxEta !== undefined && eta > maxEta)
        return fail(
          'ETA_EXCEEDS_LIMIT',
          `Estimated delivery is ${eta} min, over the ${maxEta} min limit. Choose faster dishes or ask the user.`,
          { eta_minutes: eta },
        );
      const row = await issueConfirmation(this.repo.confirmations, {
        user,
        userId,
        items,
        address: user.address,
        budgetLimit,
        now: this.now(),
      });
      const cart = await this.#viewCart(userId, budgetLimit);
      return {
        ok: true,
        confirmation_id: row.id,
        expires_at: row.expiresAt.toISOString(),
        ...cart,
        message: cart.needs_user_approval
          ? 'This order needs explicit user approval (over budget or above ₹2000). Show the cart and ask.'
          : 'Show the cart and wait for the user to say yes.',
      };
    });
  }

  /** `trustedUi` must only be set by server code handling a real UI click, never from tool arguments. */
  async placeOrder(userId, { confirmationId, ack, trustedUi = false } = {}) {
    return this.repo.withUserLock(userId, async () => {
      const store = this.repo.confirmations;
      const prior = typeof confirmationId === 'string' ? await store.get(confirmationId) : undefined;
      if (prior && prior.userId === userId && prior.used && prior.orderId) {
        // idempotent retry
        const o = await this.repo.getOrder(userId, prior.orderId);
        if (o) return { ok: true, replayed: true, ...this.#orderView(o) };
      }
      const user = await this.#user(userId),
        items = await this.#cartItems(userId);
      if (!items.length) return fail('CART_EMPTY', 'Cart is empty.');
      const rest = await this.repo.getRestaurant(items[0].dish.restaurantId);
      const rv = G.revalidateCart(user, items, rest);
      if (!rv.ok) return rv;
      const c = await checkConfirmation(store, {
        id: confirmationId,
        userId,
        user,
        items,
        address: user.address,
        ack: ack ?? {},
        trustedUi: trustedUi === true,
        now: this.now(),
      });
      if (!c.ok) return c;
      // All or nothing: use up the confirmation, write the order, link the two, empty the cart.
      const order = await this.repo.commitOrder(confirmationId, {
        userId,
        restaurantId: rest.id,
        restaurantName: rest.name,
        address: user.address,
        items: items.map((x) => ({
          dishId: x.dish.id,
          name: x.dish.name,
          qty: x.qty,
          unitPrice: x.dish.price,
        })),
        total: c.total,
        prepMinutes: Math.max(...items.map((x) => x.dish.prepMinutes)),
        etaMinutes: this.#eta(items, rest, user),
        placedAt: this.now(),
        cancelledAt: null,
      });
      if (!order) return fail('CONFIRMATION_USED', 'Already used.');
      return { ok: true, ...this.#orderView(order) };
    });
  }
  #orderView(o) {
    return {
      order_id: o.id,
      status: statusAt(o, this.now(), this.simSpeed),
      restaurant: G.cleanText(o.restaurantName),
      items: o.items.map((i) => ({ ...i, name: G.cleanText(i.name) })),
      total: o.total,
      eta_minutes: o.etaMinutes,
      delivery_address: G.cleanText(o.address, 200),
      placed_at: o.placedAt.toISOString(),
    };
  }
  /** Newest first. */
  async listOrders(userId, limit = 10) {
    const rows = await this.repo.listOrders(userId);
    return {
      ok: true,
      orders: rows
        .slice(-limit)
        .reverse()
        .map((o) => this.#orderView(o)),
    };
  }
  /** Puts a past order back in the cart, with today's prices and every rule checked again. Never places anything. */
  async reorder(userId, { orderId, replaceCart = false } = {}) {
    return this.repo.withUserLock(userId, async () => {
      const past = orderId === undefined ? (await this.repo.listOrders(userId)).at(-1) : undefined;
      const order =
        past ?? (Number.isInteger(orderId) ? await this.repo.getOrder(userId, orderId) : undefined);
      if (!order) return fail('ORDER_NOT_FOUND', 'No such order.');
      const inCart = await this.#cartItems(userId);
      if (inCart.length && !replaceCart)
        return fail(
          'CART_NOT_EMPTY',
          'The cart has other dishes. Ask the user whether to replace them, then call again with replace_cart true.',
        );
      const user = await this.#user(userId);
      const items = [];
      const skipped = [];
      const price_changes = [];
      for (const old of order.items) {
        const dish = await this.repo.getDish(old.dishId);
        const rest = dish && (await this.repo.getRestaurant(dish.restaurantId));
        const c = G.checkAddToCart(user, dish, rest, old.qty, items);
        if (!c.ok) {
          skipped.push({ name: G.cleanText(old.name), reason: c.hint });
          continue;
        }
        if (dish.price !== old.unitPrice)
          price_changes.push({ name: G.cleanText(dish.name), was: old.unitPrice, now: dish.price });
        items.push({ dish, qty: old.qty });
      }
      if (!items.length)
        return fail(
          'NOTHING_TO_REORDER',
          `None of it can be ordered now. ${skipped[0]?.reason ?? ''}`.trim(),
        );
      await this.repo.setCart(
        userId,
        items.map((x) => ({ dishId: x.dish.id, qty: x.qty })),
      );
      return { ...(await this.#viewCart(userId)), from_order: order.id, skipped, price_changes };
    });
  }
  /** What suits the hour, and dishes well below their usual price in this city. */
  async suggestions(userId) {
    const user = await this.#user(userId);
    const open = (await this.repo.listRestaurants()).filter(
      (r) => r.isOpen === true && G.normCity(r.city) === G.normCity(user.city),
    );
    const menu = await Promise.all(
      open.map(async (restaurant) => ({ restaurant, dishes: await this.repo.dishesOf(restaurant.id) })),
    );
    const view = (r, d) => ({
      ...G.toPublicDish(d),
      restaurant_name: G.cleanText(r.name),
      eta_minutes: this.#eta([{ dish: d }], r, user),
    });
    return { ok: true, ...buildIdeas({ user, menu, now: this.now(), view }) };
  }
  async trackOrder(userId, orderId) {
    const o = Number.isInteger(orderId) ? await this.repo.getOrder(userId, orderId) : undefined;
    return o ? { ok: true, ...this.#orderView(o) } : fail('ORDER_NOT_FOUND', 'No such order.');
  }
  async cancelOrder(userId, orderId) {
    return this.repo.withUserLock(userId, async () => {
      const o = Number.isInteger(orderId) ? await this.repo.getOrder(userId, orderId) : undefined;
      if (!o) return fail('ORDER_NOT_FOUND', 'No such order.');
      if (!canCancel(o, this.now(), this.simSpeed))
        return fail(
          'CANNOT_CANCEL',
          `Order is ${statusAt(o, this.now(), this.simSpeed)}; it can only be cancelled before preparation starts.`,
        );
      await this.repo.updateOrder(userId, o.id, { cancelledAt: this.now() });
      return { ok: true, ...this.#orderView(await this.repo.getOrder(userId, o.id)) };
    });
  }
}
