import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DIETS, CITY_ALIASES, expandAllergens } from './guards.js';
const scryptAsync = promisify(scrypt);

export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
export const DEFAULT_PROFILE_BUDGET = 2000; // an ABSENT budget must not constrain the user (explicit budgets stay strict; the ₹2000 re-ask rule is separate)
export const DEFAULT_CITY = 'Bengaluru'; // home city of the dataset's first restaurant (R001) and dish (D0001)
const DIET_ALIASES = {
  veg: 'veg',
  vegetarian: 'veg',
  jain: 'jain',
  eggetarian: 'eggetarian',
  eggitarian: 'eggetarian',
  egg: 'eggetarian',
  nonveg: 'nonveg',
  nonvegetarian: 'nonveg',
};
export const MAX_EVAL_USERS = 5000;
export const newToken = () => 'tg_' + randomBytes(32).toString('base64url');
export const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

/** Async on purpose: scryptSync would block the event loop and make login a DoS lever. */
export async function hashPassword(pw) {
  const salt = randomBytes(16);
  return `s1:${salt.toString('hex')}:${(await scryptAsync(pw, salt, 32)).toString('hex')}`;
}
export async function verifyPassword(pw, stored) {
  const [v, s, h] = String(stored ?? '').split(':');
  if (v !== 's1' || !s || !h) return false;
  const a = await scryptAsync(String(pw), Buffer.from(s, 'hex'), 32),
    b = Buffer.from(h, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Dishes carry tags for seven allergens only. For anything else we can go by the dish name, and must say so. */
export const uncheckedNote = (unknown) =>
  `Our dishes have no ingredient data for: ${unknown.join(', ')}. Dishes with that name are blocked, but other dishes may contain it.`;

export function validateProfile(p, { requireCity = true } = {}) {
  const errors = [],
    out = {};
  const diet = String(p?.diet ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  const canon = Object.hasOwn(DIET_ALIASES, diet) ? DIET_ALIASES[diet] : undefined;
  if (!canon) errors.push(`diet must be one of ${DIETS.join(', ')}`);
  else out.diet = canon;
  if (
    p?.allergens !== undefined &&
    p?.allergens !== null &&
    (!Array.isArray(p.allergens) ||
      p.allergens.length > 12 ||
      p.allergens.some((a) => typeof a !== 'string' || !a.trim() || a.length > 30))
  )
    errors.push('allergens must be an array of up to 12 short strings');
  else out.allergens = [...new Set((p?.allergens ?? []).map((a) => a.trim().toLowerCase()))];
  const cityRaw = String(p?.city ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const city =
    cityRaw === ''
      ? requireCity
        ? DEFAULT_CITY
        : undefined
      : Object.hasOwn(CITY_ALIASES, cityRaw)
        ? CITY_ALIASES[cityRaw]
        : undefined;
  if (!city && cityRaw !== '') errors.push(`city must be one of ${CITIES.join(', ')}`);
  else if (city) out.city = city;
  let b = p?.budget ?? DEFAULT_PROFILE_BUDGET;
  if (typeof b === 'string' && /^\d+(\.\d+)?$/.test(b.trim())) b = Number(b);
  if (typeof b === 'number' && Number.isFinite(b) && !Number.isInteger(b)) b = Math.round(b);
  if (!Number.isInteger(b) || b < 1 || b > 50000) errors.push('budget must be a number between 1 and 50000');
  else out.budget = b;
  if (
    p?.address !== undefined &&
    p?.address !== null &&
    (typeof p.address !== 'string' || p.address.length > 200)
  )
    errors.push('address must be a string up to 200 chars');
  else if (p?.address) out.address = p.address.trim();
  for (const k of ['lat', 'lng'])
    if (p?.[k] !== undefined && p?.[k] !== null) {
      if (!Number.isFinite(p[k])) errors.push(`${k} must be a number`);
      else out[k] = p[k];
    }
  if (errors.length) return { ok: false, errors };
  out.unknownAllergens = expandAllergens(out.allergens).unknown;
  return { ok: true, profile: out };
}
const PROFILE_KEYS = ['diet', 'allergens', 'city', 'budget', 'address', 'lat', 'lng'];

export class AuthService {
  constructor(repo, centroids, { maxEvalUsers = MAX_EVAL_USERS } = {}) {
    this.repo = repo;
    this.centroids = centroids;
    this.maxEvalUsers = maxEvalUsers;
    this.failures = new Map();
  }
  async createEvalUser(raw) {
    const v = validateProfile(raw);
    if (!v.ok) return v;
    // Never lock graders out: evict the oldest throwaway users instead of refusing.
    const n = await this.repo.countEvalUsers();
    if (n >= this.maxEvalUsers)
      await this.repo.evictOldestEvalUsers(Math.max(1, Math.ceil(this.maxEvalUsers * 0.1)));
    return { ok: true, ...(await this.#create({ ...v.profile, email: null, passwordHash: null })) };
  }
  async signup(email, password, raw) {
    const e = String(email ?? '')
      .trim()
      .toLowerCase();
    if (!/^[^@\s]{1,64}@[^@\s]{1,255}$/.test(e)) return { ok: false, errors: ['invalid email'] };
    if (typeof password !== 'string' || password.length < 8 || password.length > 128)
      return { ok: false, errors: ['password must be 8-128 chars'] };
    const v = validateProfile(raw);
    if (!v.ok) return v;
    if (await this.repo.getUserByEmail(e))
      return { ok: false, errors: ['email already registered'], status: 409 };
    return {
      ok: true,
      ...(await this.#create({ ...v.profile, email: e, passwordHash: await hashPassword(password) })),
    };
  }
  /** Lockout is keyed by ip+email so an attacker cannot lock a victim out from elsewhere. */
  async login(email, password, { ip = 'unknown', now = Date.now() } = {}) {
    const e = String(email ?? '')
        .trim()
        .toLowerCase(),
      key = `${ip}|${e}`;
    for (const [k, f] of this.failures) if (f.until && f.until < now - 3600_000) this.failures.delete(k);
    if (this.failures.size > 10000) this.failures.clear();
    const f = this.failures.get(key) ?? { n: 0, until: 0 };
    if (f.until > now) return { ok: false, errors: ['too many attempts'], status: 429 };
    const u = await this.repo.getUserByEmail(e);
    const good = await verifyPassword(password, u?.passwordHash ?? 's1:00:00');
    if (!u || !good) {
      f.n++;
      if (f.n >= 5) {
        f.until = now + 15 * 60000;
        f.n = 0;
      }
      this.failures.set(key, f);
      return { ok: false, errors: ['invalid credentials'], status: 401 };
    }
    this.failures.delete(key);
    const token = newToken();
    await this.repo.setToken(u.id, u.tokenHash, hashToken(token));
    return { ok: true, token, userId: u.id };
  }
  async authenticate(header) {
    const m = /^Bearer\s+(tg_[A-Za-z0-9_-]{20,100})$/.exec(String(header ?? ''));
    return m ? this.repo.getUserByTokenHash(hashToken(m[1])) : undefined;
  }
  /** Whitelist (no mass assignment) + full re-validation of the merged profile. */
  async updateProfile(userId, patch) {
    const u = await this.repo.getUser(userId);
    if (!u) return { ok: false, errors: ['no such user'] };
    const picked = Object.fromEntries(
      PROFILE_KEYS.filter((k) => patch && k in patch).map((k) => [k, patch[k]]),
    );
    const v = validateProfile({
      diet: u.diet,
      allergens: u.allergens,
      city: u.city,
      budget: u.budget,
      address: u.address,
      lat: u.lat,
      lng: u.lng,
      ...picked,
    });
    if (!v.ok) return v;
    const next = { ...v.profile };
    if (next.city !== u.city && !('lat' in picked)) {
      next.lat = this.centroids[next.city].lat;
      next.lng = this.centroids[next.city].lng;
    }
    if (next.city !== u.city && !('address' in picked)) next.address = `Test address, ${next.city}`;
    return { ok: true, user: await this.repo.updateUser(userId, next) };
  }
  /** For the `add_allergy` tool. Can only make the profile stricter. Removing one needs the user's own profile page. */
  async addAllergies(userId, words) {
    const { tags, unknown } = expandAllergens(words);
    const u = await this.repo.getUser(userId);
    const have = expandAllergens(u.allergens).tags;
    const added = [...tags].filter((t) => !have.has(t));
    const allergens = [...u.allergens, ...added];
    const r = await this.updateProfile(userId, { allergens });
    if (!r.ok || !tags.size)
      return {
        ok: false,
        code: 'INVALID_ARGUMENT',
        hint: r.errors?.join('. ') ?? 'Name at least one allergy.',
      };
    const note = unknown.length ? { note: uncheckedNote(unknown) } : {};
    return { ok: true, allergens, added, ...note };
  }
  async #create(fields) {
    const token = newToken(),
      c = this.centroids[fields.city];
    const user = await this.repo.createUser({
      ...fields,
      tokenHash: hashToken(token),
      address: fields.address ?? `Test address, ${fields.city}`,
      lat: fields.lat ?? c.lat,
      lng: fields.lng ?? c.lng,
    });
    return { token, userId: user.id, unknownAllergens: fields.unknownAllergens ?? [] };
  }
}
