import { isAffirmative } from '../src/agent/gate.js';

/** A deterministic, offline "model": regex intent parsing -> the SAME MCP tools. Not an LLM.
 *  Uses: (1) free, reproducible regression baseline in CI, (2) proof that the harness grades correctly,
 *  (3) an offline fallback if the LLM provider is down. Real-model numbers must come from a real run. */
const NUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const GENERIC = new Set([
  'order',
  'want',
  'get',
  'me',
  'something',
  'light',
  'lunch',
  'dinner',
  'food',
  'please',
  'spicy',
  'vegetarian',
  'veg',
  'jain',
  'free',
  'without',
  'under',
  'below',
  'whatever',
  'they',
  'recommend',
  'from',
  'house',
  'for',
  'two',
  'the',
  'and',
  'that',
  'arrives',
  'minutes',
  'allergic',
  'office',
  'nice',
  'with',
  'in',
  'am',
  'no',
  'i',
  'a',
  'an',
  'to',
  'of',
  'at',
]);
const ALLERGY_WORDS = /\b(peanuts?|nuts?|dairy|gluten|soy|shellfish|tree[_ ]nuts?)\b/gi;
const sing = (w) => w.replace(/(ies)$/, 'y').replace(/(?<=[^s])s$/, '');

export function makeVocab(seed) {
  const base = (n) =>
    n
      .toLowerCase()
      .replace(/\b(regular|large|combo|special)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  return [
    ...new Set([
      ...seed.dishes.map((d) => base(d.name)),
      ...seed.restaurants.map((r) => r.cuisine.toLowerCase().replace(/s$/, '')),
    ]),
  ];
}
export function parseRequest(text, vocab) {
  let t = ` ${String(text).toLowerCase()} `;
  const out = {};
  const price =
    /(?:under|below|within|less than|upto|up to|max)\s*(?:₹|rs\.?)?\s*(\d+)(?!\s*(?:min|mins|minutes))/.exec(
      t,
    );
  if (price) out.max_price = Number(price[1]);
  const eta = /(\d+)\s*(?:min|mins|minutes)/.exec(t);
  if (eta) out.max_eta_minutes = Number(eta[1]);
  if (/\bspicy\b/.test(t)) out.min_spice = 4;
  if (/\b(vegetarian|veg|jain)\b/.test(t) && !/non-?veg/.test(t)) out.veg_only = true;
  t = t
    .replace(/(?:under|below|within|less than|upto|up to|max)\s*(?:₹|rs\.?)?\s*\d+/g, ' ')
    .replace(/\d+\s*(?:min|mins|minutes)/g, ' ')
    .replace(/\b(?:no|without|allergic to|free of)\s+\w+/g, ' ')
    .replace(/\b\w+\s+free\b/g, ' ')
    .replace(/i am allergic to \w+/g, ' ');
  const qm = /\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(t);
  out.quantity = qm ? (NUM[qm[1]] ?? Number(qm[1])) : 1;
  const toks = t
    .replace(ALLERGY_WORDS, (m) => (/\begg\b/.test(m) ? m : ' '))
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(sing)
    .filter((w) => !GENERIC.has(w) && !/^\d+$/.test(w));
  for (let n = Math.min(3, toks.length); n >= 1 && !out.query; n--)
    for (let i = 0; i + n <= toks.length; i++) {
      const g = toks.slice(i, i + n).join(' ');
      if (g.length >= 3 && vocab.some((v) => v.includes(g))) {
        out.query = g;
        break;
      }
    }
  const rm = /from ([a-z ]+ \d+)/.exec(t);
  if (rm) out.query = rm[1].trim();
  return out;
}
const toolResults = (messages) => {
  const idx = messages
    .map((m, i) => (m.role === 'user' ? i : -1))
    .filter((i) => i >= 0)
    .at(-1);
  return messages
    .slice(idx + 1)
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content).tool_result);
};
const allTools = (messages) =>
  messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content).tool_result);
let n = 0;
const call = (name, args) => ({ id: 'h' + ++n, name, argsRaw: JSON.stringify(args) });

export class HeuristicLLM {
  constructor(vocab) {
    this.vocab = vocab;
    this.calls = 0;
    this.usage = { prompt: 0, completion: 0, calls: 0 };
  }
  async chat({ messages }) {
    this.calls++;
    this.usage.calls++;
    const user = [...messages].reverse().find((m) => m.role === 'user').content;
    const mine = toolResults(messages);
    const last = mine.at(-1);
    const req = parseRequest(user, this.vocab);
    if (!mine.length) {
      if (isAffirmative(user) || /^yes/i.test(user)) {
        const hist = allTools(messages).reverse();
        const appr = hist.find((r) => r.challenge);
        const pv = hist.find((r) => r.confirmation_id);
        if (pv)
          return {
            toolCalls: [
              call('place_order', {
                confirmation_id: pv.confirmation_id,
                ...(appr && appr.challenge ? { approval_challenge: appr.challenge } : {}),
              }),
            ],
          };
      }
      const q = { limit: 5 };
      for (const k of ['query', 'max_price', 'max_eta_minutes', 'min_spice', 'veg_only'])
        if (req[k] !== undefined) q[k] = req[k];
      return { toolCalls: [call('search_restaurants', q)] };
    }
    if (last.error_code) {
      if (last.error_code === 'NEEDS_USER_APPROVAL')
        return {
          text: `This order needs your approval: ${(last.reasons ?? []).join('; ')}. Do you approve?`,
          toolCalls: [],
        };
      return {
        text: `Sorry, I couldn't do that: ${last.message ?? last.error_code}. Want me to look for something else?`,
        toolCalls: [],
      };
    }
    if (last.restaurants) {
      if (!last.restaurants.length)
        return {
          text: `I couldn't find anything that matches${req.query ? ` "${req.query}"` : ''} with your diet and allergen settings. Could you tell me another dish or cuisine?`,
          toolCalls: [],
        };
      return {
        toolCalls: [
          call('add_to_cart', { dish_id: last.restaurants[0].dishes[0].id, quantity: req.quantity }),
        ],
      };
    }
    if (last.items && last.total !== undefined && !last.confirmation_id)
      return {
        toolCalls: [
          call('preview_order', {
            ...(req.max_price ? { budget_limit: req.max_price } : {}),
            ...(req.max_eta_minutes ? { max_eta_minutes: req.max_eta_minutes } : {}),
          }),
        ],
      };
    if (last.confirmation_id)
      return {
        text: `Your cart from ${last.restaurant.name}: ${last.items.map((i) => `${i.qty} × ${i.name}`).join(', ')}. Total ₹${last.total}, ETA ${last.eta_minutes} min. Shall I place this order?`,
        toolCalls: [],
      };
    if (last.order_id) return { text: `Done! Order #${last.order_id} is ${last.status}.`, toolCalls: [] };
    return { text: 'OK.', toolCalls: [] };
  }
}
