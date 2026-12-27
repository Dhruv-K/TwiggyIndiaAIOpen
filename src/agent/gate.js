import { allergensIn, expandAllergens } from '../domain/guards.js';

/** Code-level human-in-the-loop. The model can ASK to place an order; only this gate lets the call through.
 *  State advances from server events and real user messages, never from model text. */
const AFFIRM = new Set([
  'yes',
  'y',
  'yeah',
  'yep',
  'yup',
  'haan',
  'han',
  'ha',
  'hanji',
  'ok',
  'okay',
  'sure',
  'confirm',
  'confirmed',
  'proceed',
  'bilkul',
  'theek',
  'thik',
  'ahead',
  'approve',
  'approved',
  'हाँ',
  'हां',
  'हा',
  'ठीक',
]);
const FILLER = new Set([
  'please',
  'pls',
  'plz',
  'it',
  'order',
  'the',
  'now',
  'go',
  'ahead',
  'kar',
  'karo',
  'do',
  'de',
  'dijiye',
  'ji',
  'bhai',
  'thanks',
  'thank',
  'you',
  'place',
  'hai',
  'that',
  'is',
  'fine',
  'this',
  'one',
  'sir',
  'कर',
  'करो',
  'दो',
  'दीजिये',
  'जी',
  'है',
]);
/** "Do it" in the ways people say it after a preview. */
const DO_IT = [
  'do it',
  'place it',
  'place order',
  'place the order',
  'place this order',
  'kar do',
  'kardo',
  'कर दो',
];
const THUMBS = /^\s*(👍|✅|👌|🆗)[\u{1F3FB}-\u{1F3FF}]?\s*$/u;

/** Pure confirmation only. Anything with extra content ("yes but make it two", "no", "yes and add naan") is NOT one. */
export function isAffirmative(text) {
  if (THUMBS.test(String(text ?? ''))) return true;
  if (/\?|^\s*(is|can|should|kya)\b/i.test(String(text ?? ''))) return false; // "is it ok?" asks, it does not confirm
  const toks = String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!toks.length || toks.length > 6) return false;
  const said = ` ${toks.join(' ')} `;
  const goAhead = toks.some((t) => AFFIRM.has(t)) || DO_IT.some((p) => said.includes(` ${p} `));
  return goAhead && toks.every((t) => AFFIRM.has(t) || FILLER.has(t) || t === 'kardo');
}
const NEGATED_CANCEL = /\b(don'?t|do not|dont|never|not|mat|na)\b[^.!?\n]{0,25}\bcancel/i;
export const asksToCancel = (text) => {
  const t = String(text ?? '');
  return /\b(cancel|nahi chahiye|nahin chahiye|mat bhejo)\b/i.test(t) && !NEGATED_CANCEL.test(t);
};

/** An order id counts only when written as one: "order 7", "order id 7", "#7", "cancel 7". "cancel my order of 2 dosas" has none. */
export function mentionedOrderId(text) {
  const t = String(text ?? '');
  const m =
    /\border\s*(?:id|no\.?|number)?\s*#?\s*(\d+)\b/i.exec(t) ??
    /#\s*(\d+)\b/.exec(t) ??
    /\bcancel\s+(\d+)\W*$/i.exec(t);
  return m ? Number(m[1]) : null;
}

const BLOCK = (message) => ({ allowed: false, error_code: 'USER_CONFIRMATION_REQUIRED', message });

export class ConfirmGate {
  constructor(state) {
    this.preview = null;
    this.approval = null;
    this.cancel = null; // { orderId | null } once the user has asked to cancel something
    this.lastUser = '';
    this.declined = false; // this message turned down a cart that was shown
    if (state) Object.assign(this, JSON.parse(JSON.stringify(state)));
  }
  toJSON() {
    return { preview: this.preview, approval: this.approval, cancel: this.cancel, lastUser: this.lastUser };
  }
  onUserMessage(text) {
    this.lastUser = String(text ?? '');
    const yes = isAffirmative(text);
    if (this.preview?.shown) this.preview.yes = yes;
    if (this.approval?.shown) this.approval.yes = yes;
    // A cancel request stays open for one follow-up "yes" ("are you sure?" -> "yes"). Any other message closes it.
    if (asksToCancel(text)) this.cancel = { orderId: mentionedOrderId(text) };
    else if (!yes) this.cancel = null;
    // The user was shown a list of orders and now agrees: exactly those may be cancelled.
    if (yes && this.cancel?.ids) this.cancel.confirmed = true;
    this.declined = false;
    if (/^\s*(no|nahi|nahin|nope|cancel)\b/i.test(text)) {
      this.declined = Boolean(this.preview?.shown);
      this.preview = null;
      this.approval = null;
    }
  }
  onToolResult(name, args, res) {
    if (res.isError) {
      if (name === 'place_order' && res.data?.error_code === 'NEEDS_USER_APPROVAL')
        this.approval = {
          challenge: res.data.challenge,
          reasons: res.data.reasons,
          shown: false,
          yes: false,
        };
      return;
    }
    if (name === 'preview_order') {
      this.preview = { id: res.data.confirmation_id, shown: false, yes: false, data: res.data };
      this.approval = null;
    } else if ((name === 'search_restaurants' || name === 'get_menu') && this.preview?.shown) {
      // The user went back to browsing, so a later "yes" may answer something else. The cart must be shown again.
      // The Approve button on the card still works: it names the exact order.
      this.preview.movedOn = true;
    } else if (['add_to_cart', 'reorder', 'place_order'].includes(name)) {
      this.preview = null;
      this.approval = null;
    } // any cart edit invalidates what the user saw
    else if (name === 'cancel_order' && !this.cancel?.ids) this.cancel = null; // one request cancels one order
  }
  onTurnEnd() {
    // `fresh`: shown in the turn that just ended, so the next "yes" can only be about it.
    for (const x of [this.preview, this.approval]) {
      if (!x) continue;
      x.fresh = !x.shown;
      x.shown = true;
    }
  }
  check(name, args) {
    if (name === 'place_order') {
      const p = this.preview;
      if (!p || args?.confirmation_id !== p.id)
        return BLOCK(
          "No current preview for this id. Call preview_order, show the cart, and wait for the user's yes.",
        );
      if (!p.shown)
        return BLOCK(
          'The cart preview has not been shown to the user yet. End your turn with the preview and wait for their reply.',
        );
      if (p.movedOn)
        return BLOCK(
          'The user has been browsing since this preview. Call preview_order again, show it, and ask.',
        );
      if (!p.yes)
        return BLOCK(
          'The user has not explicitly confirmed. Wait for a clear "yes" in their latest message.',
        );
      if (args.approval_challenge !== undefined) {
        const a = this.approval;
        if (!a || a.challenge !== args.approval_challenge) return BLOCK('Invalid approval challenge.');
        if (!a.shown || !a.yes)
          return BLOCK(
            'The user has not approved the over-budget / large-order amount yet. Ask, then wait for their reply.',
          );
      }
      return { allowed: true };
    }
    if (name === 'add_allergy') {
      const said = allergensIn(this.lastUser);
      const asked = [...expandAllergens(args?.allergens).tags];
      const text = this.lastUser.toLowerCase();
      if (!asked.every((t) => said.has(t) || text.includes(t.replace(/_/g, ' '))))
        return BLOCK('The latest user message does not name this allergy. Save only what the user said.');
    }
    if (name === 'cancel_order') {
      if (!this.cancel) return BLOCK('The user did not ask to cancel an order.');
      if (this.cancel.ids && !(this.cancel.confirmed && this.cancel.ids.includes(args?.order_id)))
        return BLOCK('The user has not confirmed cancelling this order yet.');
      if (!this.cancel.ids && this.cancel.orderId !== null && this.cancel.orderId !== args?.order_id)
        return BLOCK('That order id is not the one the user mentioned.');
    }
    return { allowed: true };
  }
  consume(name, args) {
    if (name === 'place_order' && args?.approval_challenge !== undefined && this.approval)
      this.approval.yes = false;
  }
}
