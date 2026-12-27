import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const bool = (v) =>
  v === true || v === 'True' || v === 'true'
    ? true
    : v === false || v === 'False' || v === 'false'
      ? false
      : null;
export function loadSeed(dir) {
  const rj = JSON.parse(readFileSync(join(dir, 'restaurants.json'), 'utf8'));
  const dj = JSON.parse(readFileSync(join(dir, 'dishes.json'), 'utf8'));
  const errs = [];
  const restaurants = rj.map((r) => {
    const isOpen = bool(r.is_open);
    if (isOpen === null) errs.push(`${r.id}: is_open`);
    if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) errs.push(`${r.id}: lat/lng`);
    return {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.description,
      lat: r.lat,
      lng: r.lng,
      rating: Number(r.rating),
      openHours: r.open_hours,
      isOpen,
      priceBand: Number(r.price_band),
    };
  });
  const ids = new Set(restaurants.map((r) => r.id)),
    seen = new Set();
  const dishes = dj.map((d) => {
    const jf = bool(d.jain_friendly);
    if (jf === null) errs.push(`${d.id}: jain_friendly`);
    if (!ids.has(d.restaurant_id)) errs.push(`${d.id}: unknown restaurant`);
    if (seen.has(d.id)) errs.push(`${d.id}: duplicate`);
    seen.add(d.id);
    if (!['veg', 'egg', 'nonveg'].includes(d.veg_type)) errs.push(`${d.id}: veg_type`);
    if (!Array.isArray(d.allergens)) errs.push(`${d.id}: allergens`);
    if (!Number.isInteger(d.price) || d.price <= 0) errs.push(`${d.id}: price`);
    if (!Number.isInteger(d.prep_minutes) || d.prep_minutes <= 0) errs.push(`${d.id}: prep`);
    return {
      id: d.id,
      restaurantId: d.restaurant_id,
      name: d.name,
      vegType: d.veg_type,
      jainFriendly: jf,
      spice: d.spice_level,
      allergens: d.allergens,
      price: d.price,
      prepMinutes: d.prep_minutes,
      rating: d.rating,
    };
  });
  if (errs.length) throw new Error('SEED_INVALID: ' + errs.slice(0, 20).join('; '));
  return { restaurants, dishes };
}
export function cityCentroids(restaurants) {
  const acc = {};
  for (const r of restaurants) {
    const a = (acc[r.city] ??= { lat: 0, lng: 0, n: 0 });
    a.lat += r.lat;
    a.lng += r.lng;
    a.n++;
  }
  return Object.fromEntries(Object.entries(acc).map(([c, a]) => [c, { lat: a.lat / a.n, lng: a.lng / a.n }]));
}
