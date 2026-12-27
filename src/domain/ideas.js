/** Suggestions from real data only: what suits the hour, and dishes priced well below what the same dish costs nearby.
 *  There are no coupon codes. A deal never changes a price, so every total stays price times quantity. */
import * as G from './guards.js';

const MEALS = [
  { name: 'breakfast', from: 5, cuisines: ['South Indian', 'Healthy'] },
  { name: 'lunch', from: 11, cuisines: ['North Indian', 'South Indian', 'Healthy', 'Biryani'] },
  { name: 'snack', from: 16, cuisines: ['Street Food', 'Desserts'] },
  { name: 'dinner', from: 19, cuisines: ['Biryani', 'North Indian', 'Chinese', 'Seafood'] },
  { name: 'late night', from: 23, cuisines: ['Desserts', 'Street Food', 'Chinese'] },
];
const DEAL_MIN_PERCENT = 20; // below the usual price
const DEAL_MIN_SAMPLES = 4; // fewer prices than this do not show what is "usual"

/** The meal for this moment in India, where every restaurant is. */
export function mealAt(now) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(
      now,
    ),
  );
  return MEALS.findLast((m) => hour >= m.from) ?? MEALS.at(-1);
}
const median = (list) => {
  const s = list.toSorted((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
};
/** The best few, at most one per restaurant, so the list stays varied. */
function pick(list, n) {
  const seen = new Set();
  return list.filter((x) => !seen.has(x.restaurant_id) && seen.add(x.restaurant_id)).slice(0, n);
}

/** `menu` is [{ restaurant, dishes }] for the open restaurants of the user's city. */
export function buildIdeas({ user, menu, now, view, count = 3 }) {
  const meal = mealAt(now);
  const pricesByName = Map.groupBy(
    menu.flatMap((m) => m.dishes),
    (d) => d.name,
  );
  const safe = menu.flatMap(({ restaurant, dishes }) =>
    dishes
      .filter((d) => G.checkDish(user, d).ok && d.price <= user.budget)
      .map((d) => ({ dish: d, cuisine: restaurant.cuisine, shown: view(restaurant, d) })),
  );
  const byRating = safe.toSorted((a, b) => b.dish.rating - a.dish.rating);
  const fits = byRating.filter((x) => meal.cuisines.includes(x.cuisine));
  const deals = safe
    .map((x) => {
      const prices = pricesByName.get(x.dish.name).map((d) => d.price);
      if (prices.length < DEAL_MIN_SAMPLES) return null;
      const usual = median(prices);
      return { ...x.shown, usual_price: usual, saving_percent: Math.round((1 - x.dish.price / usual) * 100) };
    })
    .filter((x) => x && x.saving_percent >= DEAL_MIN_PERCENT)
    .sort((a, b) => b.saving_percent - a.saving_percent || b.rating - a.rating);
  return {
    meal: meal.name,
    for_now: pick(
      (fits.length ? fits : byRating).map((x) => x.shown),
      count,
    ),
    deals: pick(deals, count),
  };
}
