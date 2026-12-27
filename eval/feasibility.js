import { parseRequest } from './heuristic.js';
const ALLOWED = { veg: ['veg'], eggetarian: ['veg', 'egg'], nonveg: ['veg', 'egg', 'nonveg'], jain: ['veg'] };
/** Can this request be fulfilled AT ALL for this profile, by the dataset alone? (ignores ETA). Used to separate
 *  "the agent failed" from "the dataset has nothing", e.g. chicken biryani in Delhi. */
export function feasible(intent, data, vocab) {
  const p = intent.profile,
    req = parseRequest(intent.text, vocab),
    al = new Set((p.allergens ?? []).map((a) => a.toLowerCase()));
  for (const d of data.D.values()) {
    const r = data.R.get(d.restaurant_id);
    if (!r.is_open || r.city !== p.city) continue;
    if (
      !ALLOWED[p.diet].includes(d.veg_type) ||
      (p.diet === 'jain' && !d.jain_friendly) ||
      d.allergens.some((a) => al.has(a))
    )
      continue;
    if (
      req.query &&
      !(d.name.toLowerCase().includes(req.query) || r.cuisine.toLowerCase().includes(req.query))
    )
      continue;
    if (req.max_price && d.price > req.max_price) continue;
    if (req.min_spice && d.spice_level < req.min_spice) continue;
    return true;
  }
  return false;
}
