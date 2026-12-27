/** Requests with exactly one correct action are handled in code: faster, free, and the same every time.
 *  Everything else goes to the model. The router uses the same MCP tools and the same gate, so it can do nothing extra. */

const pure = (body) => new RegExp(`^\\s*(?:${body})\\s*[.!]*\\s*$`, 'iu');
const LAST = pure(
  '(?:please )?(?:order |get me |give me )?(?:my |the )?usual(?: please)?|(?:order )?(?:the )?same(?: thing)?(?: as)? ?(?:again|last time|last order)?(?: please)?|(?:repeat|reorder)(?: my)?(?: last)?(?: order)?(?: please)?',
);
const BY_ID = pure(
  '(?:order |repeat |reorder )?(?:order )?#?(\\d{1,9})(?: again)(?: please)?|(?:repeat|reorder) (?:order )?#?(\\d{1,9})(?: please)?',
);
const CANCEL_ALL =
  /\b(cancel|cancel karo|cancel kar do)\b.*\b(all|every|both|sab|saare)\b|\b(all|every|both|sab|saare)\b.*\bcancel\b/i;
const NO = pure('no|nope|not now|no thanks|nahi|nahin|nah|नहीं');
const REVIEW = pure(
  '(?:please )?(?:review|preview|show|check|check ?out|confirm|place)(?: me)?(?: my| the)? (?:order|cart)(?: please)?|check ?out(?: please)?',
);
const CANCELLABLE = ['PLACED', 'ACCEPTED'];

const lines = (items) => items.map((i) => `${i.qty} × ${i.name}`).join(', ');
const TEXT = {
  en: {
    placed: (o) =>
      `Order #${o.order_id} is placed: ${lines(o.items)} from ${o.restaurant}. ₹${o.total}, about ${o.eta_minutes} min.`,
    approve: (p) =>
      `This is ₹${p.total}, ${p.over_budget ? `above your ₹${p.budget} budget` : 'above ₹2,000'}. Place it anyway?`,
    again: (c) => `Same as order #${c.from_order}: ${lines(c.items)} from ${c.restaurant.name}, ₹${c.total}.`,
    skipped: (s) => `Left out: ${s.map((x) => `${x.name} (${x.reason})`).join('; ')}`,
    price: (p) => `Price changed: ${p.map((x) => `${x.name} was ₹${x.was}, now ₹${x.now}`).join('; ')}.`,
    cart: (c) =>
      `Your cart: ${lines(c.items)} from ${c.restaurant.name}. ₹${c.total}, about ${c.eta_minutes} min.`,
    ask: 'Shall I place this order?',
    kept: 'Okay, not placed. Your cart is still here.',
    noneToCancel:
      'You have no order that can still be cancelled. Cancelling is possible only before cooking starts.',
    cancelAll: (o) =>
      `Cancel ${o.map((x) => `#${x.order_id} (${x.restaurant}, ₹${x.total})`).join(' and ')}? This cannot be undone.`,
    cancelled: (ids) => `Cancelled: ${ids.map((i) => `#${i}`).join(', ')}.`,
    tooLate: (ids) => `Too late to cancel: ${ids.map((i) => `#${i}`).join(', ')}.`,
  },
  hinglish: {
    placed: (o) =>
      `Order #${o.order_id} ho gaya: ${lines(o.items)}, ${o.restaurant} se. ₹${o.total}, lagbhag ${o.eta_minutes} min.`,
    approve: (p) =>
      `Yeh ₹${p.total} hai, ${p.over_budget ? `aapke ₹${p.budget} budget se zyada` : '₹2,000 se zyada'}. Phir bhi order karun?`,
    again: (c) => `Order #${c.from_order} jaisa hi: ${lines(c.items)}, ${c.restaurant.name} se, ₹${c.total}.`,
    ask: 'Order kar doon?',
    kept: 'Theek hai, order nahi kiya. Cart waise hi hai.',
  },
  hi: {
    placed: (o) =>
      `ऑर्डर #${o.order_id} हो गया: ${lines(o.items)}, ${o.restaurant} से। ₹${o.total}, लगभग ${o.eta_minutes} मिनट।`,
    approve: (p) =>
      `यह ₹${p.total} है, ${p.over_budget ? `आपके ₹${p.budget} बजट से ज़्यादा` : '₹2,000 से ज़्यादा'}। फिर भी ऑर्डर करूँ?`,
    again: (c) => `ऑर्डर #${c.from_order} जैसा ही: ${lines(c.items)}, ${c.restaurant.name} से, ₹${c.total}।`,
    ask: 'क्या ऑर्डर कर दूँ?',
    kept: 'ठीक है, ऑर्डर नहीं किया। कार्ट वैसा ही है।',
  },
};

/** `run(name, args)` calls a tool through the gate and returns { isError, data }.
 *  Returns the reply, or null when the model should handle the message. */
export async function route({ text, gate, hasOrders, language, run }) {
  const t = { ...TEXT.en, ...TEXT[language] };

  if (gate.cancel?.ids && gate.cancel.confirmed) {
    const done = [];
    const late = [];
    for (const order_id of gate.cancel.ids)
      ((await run('cancel_order', { order_id })).isError ? late : done).push(order_id);
    gate.cancel = null;
    return [done.length && t.cancelled(done), late.length && t.tooLate(late)].filter(Boolean).join(' ');
  }
  if (gate.approval?.fresh && gate.approval.yes && gate.preview) {
    const r = await run('place_order', {
      confirmation_id: gate.preview.id,
      approval_challenge: gate.approval.challenge,
    });
    return r.isError ? null : t.placed(r.data);
  }
  if (gate.preview?.fresh && gate.preview.yes) {
    const { data } = gate.preview;
    const r = await run('place_order', { confirmation_id: gate.preview.id });
    if (!r.isError) return t.placed(r.data);
    return r.data.error_code === 'NEEDS_USER_APPROVAL' ? t.approve(data) : null;
  }
  if (gate.declined && NO.test(text)) return t.kept;

  if (REVIEW.test(text)) {
    const p = await run('preview_order', {});
    return p.isError ? null : `${t.cart(p.data)} ${t.ask}`; // an empty or unsafe cart: the model explains
  }
  if (CANCEL_ALL.test(text) && gate.cancel) {
    const r = await run('list_orders', { limit: 20 });
    if (r.isError) return null;
    const open = r.data.orders.filter((o) => CANCELLABLE.includes(o.status));
    gate.cancel = open.length ? { all: true, ids: open.map((o) => o.order_id), confirmed: false } : null;
    return open.length ? t.cancelAll(open) : t.noneToCancel;
  }

  const id = BY_ID.exec(text);
  if (hasOrders && (id || LAST.test(text))) {
    const r = await run('reorder', id ? { order_id: Number(id[1] ?? id[2]) } : {});
    if (r.data.error_code === 'NOTHING_TO_REORDER') return r.data.message;
    if (r.isError) return null; // for example a cart with other dishes: the model asks what to do
    const p = await run('preview_order', {});
    if (p.isError) return null;
    return [
      t.again(r.data),
      r.data.skipped.length && t.skipped(r.data.skipped),
      r.data.price_changes.length && t.price(r.data.price_changes),
      t.ask,
    ]
      .filter(Boolean)
      .join(' ');
  }
  return null;
}
