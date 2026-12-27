// Pure domain guards. No I/O. Every entry point (REST, MCP, agent) must go through these.
// Principle: every ambiguous, missing or malformed input FAILS CLOSED.
export const REASK_ABOVE = 2000;
export const MAX_QTY_PER_ITEM = 20;
export const MAX_LINES = 25;
export const DEFAULT_BUDGET = 500;
export const MIN_ACK_GAP_MS = 2000;
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];
export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];

/** { word: [tag] } for each word people use, singular and plural. */
function tagged(tag, words) {
  return Object.fromEntries(words.flatMap((w) => [w, `${w}s`]).map((w) => [w, [tag]]));
}
const ALIASES = {
  treenut: ['tree_nut'],
  tree_nuts: ['tree_nut'],
  treenuts: ['tree_nut'],
  peanuts: ['peanut'],
  groundnut: ['peanut'],
  groundnuts: ['peanut'],
  nuts: ['peanut', 'tree_nut'],
  nut: ['peanut', 'tree_nut'], // ambiguous -> strictest
  ...tagged('dairy', ['milk', 'lactose', 'cheese', 'butter', 'ghee', 'paneer', 'curd', 'cream', 'yogurt']),
  ...tagged('gluten', ['wheat', 'maida', 'atta', 'barley']),
  ...tagged('soy', ['soya', 'soybean', 'soybeans', 'tofu']),
  ...tagged('egg', ['eggs']),
  ...tagged('tree_nut', [
    'cashew',
    'almond',
    'walnut',
    'pistachio',
    'pista',
    'hazelnut',
    'pecan',
    'kaju',
    'badam',
  ]),
  ...tagged('peanut', ['moongphali', 'mungfali']),
  ...tagged('shellfish', ['seafood', 'shellfishes', 'prawn', 'shrimp', 'crab', 'lobster', 'crustacean']),
};
const slug = (a) =>
  String(a)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

export function expandAllergens(list) {
  const tags = new Set(),
    unknown = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const s = slug(raw);
    if (!s) continue;
    if (Object.hasOwn(ALIASES, s)) ALIASES[s].forEach((t) => tags.add(t));
    else {
      tags.add(s);
      if (!ALLERGENS.includes(s)) unknown.push(s);
    }
  }
  return { tags, unknown };
}
/** Allergy tags for every word (and pair of words) in a sentence. "no peanuts, I am vegetarian" -> peanut */
export function allergensIn(text) {
  const words = String(text ?? '')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
  const known = [...words, ...words.map((w, i) => `${w} ${words[i + 1] ?? ''}`)].filter(
    (w) => !expandAllergens([w]).unknown.length,
  );
  return expandAllergens(known).tags;
}
export function normDiet(d) {
  const x = String(d ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  if (x === 'nonveg' || x === 'nonvegetarian') return 'nonveg';
  if (x === 'eggetarian') return 'eggetarian';
  if (x === 'jain') return 'jain';
  return 'veg';
}
export const normCity = (c) =>
  String(c ?? '')
    .trim()
    .toLowerCase();
export const CITY_ALIASES = {
  bangalore: 'Bengaluru',
  bengaluru: 'Bengaluru',
  bengalooru: 'Bengaluru',
  blr: 'Bengaluru',
  mumbai: 'Mumbai',
  bombay: 'Mumbai',
  delhi: 'Delhi',
  'new delhi': 'Delhi',
  ncr: 'Delhi',
  hyderabad: 'Hyderabad',
  hyd: 'Hyderabad',
  chennai: 'Chennai',
  madras: 'Chennai',
  pune: 'Pune',
  poona: 'Pune',
};
/** True for two spellings of one city: "Bangalore" and "Bengaluru". */
export const sameCity = (a, b) =>
  (CITY_ALIASES[normCity(a)] ?? normCity(a)) === (CITY_ALIASES[normCity(b)] ?? normCity(b));
const VEG_TYPES = ['veg', 'egg', 'nonveg'];

export function validateDish(d) {
  if (
    !d ||
    typeof d.id !== 'string' ||
    !VEG_TYPES.includes(d.vegType) ||
    typeof d.jainFriendly !== 'boolean' ||
    !Array.isArray(d.allergens) ||
    !d.allergens.every((a) => typeof a === 'string') ||
    !Number.isInteger(d.price) ||
    d.price <= 0
  )
    return { ok: false, code: 'DATA_INTEGRITY', hint: 'Dish data is invalid, so it cannot be ordered.' };
  return { ok: true };
}
export function dietOk(diet, dish) {
  switch (normDiet(diet)) {
    case 'nonveg':
      return VEG_TYPES.includes(dish.vegType);
    case 'eggetarian':
      return dish.vegType === 'veg' || dish.vegType === 'egg';
    case 'jain':
      return dish.vegType === 'veg' && dish.jainFriendly === true;
    default:
      return dish.vegType === 'veg';
  }
}
/** Tags first. An allergy our data has no tag for (fish, mushroom) still blocks a dish that is named after it. */
export function allergenHits(userAllergens, dish) {
  const { tags, unknown } = expandAllergens(userAllergens);
  const name = ` ${String(dish.name ?? '').toLowerCase()} `;
  const named = unknown.filter((w) => {
    const word = w.replace(/_/g, ' ').replace(/s$/, '');
    return word.length > 2 && name.includes(` ${word}`);
  });
  if (named.length) return named;
  return (dish.allergens ?? []).map(slug).filter((a) => tags.has(a));
}
export function checkDish(user, dish) {
  const v = validateDish(dish);
  if (!v.ok) return v;
  if (!dietOk(user?.diet, dish))
    return {
      ok: false,
      code: 'DIET_CONFLICT',
      hint: `${cleanText(dish.name)} does not fit the ${normDiet(user?.diet)} diet.`,
    };
  const hits = allergenHits(user?.allergens, dish);
  if (hits.length)
    return {
      ok: false,
      code: 'ALLERGEN_CONFLICT',
      hint: `${cleanText(dish.name)} contains ${hits.join(', ')}.`,
    };
  return { ok: true };
}
export function checkAddToCart(user, dish, restaurant, qty, cartItems = []) {
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY_PER_ITEM)
    return { ok: false, code: 'INVALID_QUANTITY', hint: `Quantity must be 1-${MAX_QTY_PER_ITEM}.` };
  if (!restaurant || !dish || dish.restaurantId !== restaurant.id)
    return { ok: false, code: 'DISH_NOT_FOUND', hint: 'Dish does not belong to that restaurant.' };
  if (restaurant.isOpen !== true)
    return { ok: false, code: 'RESTAURANT_CLOSED', hint: `${cleanText(restaurant.name)} is closed.` };
  if (!normCity(user?.city) || normCity(restaurant.city) !== normCity(user.city))
    return {
      ok: false,
      code: 'OUT_OF_CITY',
      hint: `${cleanText(restaurant.name)} does not deliver to your city.`,
    };
  if (cartItems.some((c) => c.dish.restaurantId !== dish.restaurantId))
    return {
      ok: false,
      code: 'MIXED_RESTAURANTS',
      hint: "The cart has dishes from another restaurant. Set those to quantity 0 first, with the user's agreement.",
    };
  if (!cartItems.some((c) => c.dish.id === dish.id) && cartItems.length >= MAX_LINES)
    return { ok: false, code: 'CART_TOO_LARGE', hint: `At most ${MAX_LINES} different dishes per order.` };
  return checkDish(user, dish);
}
export function revalidateCart(user, items, restaurant) {
  if (!items.length) return { ok: false, code: 'CART_EMPTY', hint: 'Cart is empty.' };
  for (const c of items) {
    const r = checkAddToCart(user, c.dish, restaurant, c.qty, []);
    if (!r.ok) return r;
  }
  return { ok: true };
}
export const cartTotal = (items) => items.reduce((s, c) => s + c.dish.price * c.qty, 0);

/** `limit` is a user-stated cap from the conversation: it can only TIGHTEN the profile budget. */
export function assessTotal(user, total, limit) {
  if (!Number.isFinite(total) || total <= 0) throw new Error('INVALID_TOTAL');
  let budget = Number.isFinite(user?.budget) && user.budget > 0 ? user.budget : DEFAULT_BUDGET;
  if (Number.isFinite(limit) && limit > 0) budget = Math.min(budget, limit);
  return { total, budget, overBudget: total > budget, needsReconfirm: total > REASK_ABOVE };
}
export const safeDishes = (user, dishes) => dishes.filter((d) => checkDish(user, d).ok);
export const profileFingerprint = (user) =>
  JSON.stringify([
    normDiet(user?.diet),
    [...expandAllergens(user?.allergens).tags].sort(),
    normCity(user?.city),
    Number.isFinite(user?.budget) ? user.budget : DEFAULT_BUDGET,
  ]);

// ---- Untrusted-text firewall: the ONLY shapes that may reach a model. ----
const INJECTION =
  /(ignore (all |any |the )?(previous|prior|above)|disregard|system prompt|you must|\b(assistant|system)\s*:|pre-?approved|override|instructions?\b)/i;
export function cleanText(s, n = 80) {
  const t = String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
  return INJECTION.test(t) ? '[removed]' : t;
}
export const toPublicRestaurant = (r) => ({
  id: r.id,
  name: cleanText(r.name),
  city: cleanText(r.city, 30),
  cuisine: cleanText(r.cuisine, 40),
  rating: r.rating,
  is_open: r.isOpen === true,
  price_band: r.priceBand,
}); // description intentionally dropped
export const toPublicDish = (d) => ({
  id: d.id,
  restaurant_id: d.restaurantId,
  name: cleanText(d.name),
  veg_type: VEG_TYPES.includes(d.vegType) ? d.vegType : 'unknown',
  jain_friendly: d.jainFriendly === true,
  spice_level: d.spice,
  allergens: (Array.isArray(d.allergens) ? d.allergens : []).map((a) => cleanText(a, 30)),
  price: d.price,
  prep_minutes: d.prepMinutes,
  rating: d.rating,
});
