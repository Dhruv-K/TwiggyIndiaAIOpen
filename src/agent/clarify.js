/** Deterministic ask-vs-act pre-check. Runs BEFORE the model, costs nothing, and cannot be talked out of it. */
const STOP = new Set([
  'a',
  'an',
  'the',
  'me',
  'my',
  'i',
  'want',
  'get',
  'order',
  'give',
  'some',
  'something',
  'anything',
  'please',
  'pls',
  'for',
  'to',
  'now',
  'can',
  'you',
  'could',
  'would',
  'like',
  'need',
  'is',
  'am',
  'im',
  "i'm",
  'hungry',
  'food',
  'eat',
  'nice',
  'good',
  'great',
  'best',
  'surprise',
  'whatever',
  'bhookh',
  'kuch',
  'khana',
  'mujhe',
  'do',
  'dedo',
  'de',
  'accha',
  'acha',
  'khilao',
  'dikhao',
  'chahiye',
  'yaar',
  'bhai',
  'hai',
  'कुछ',
  'अच्छा',
  'खाना',
  'खिलाओ',
  'दिखाओ',
  'मुझे',
  'भूख',
  'लगी',
  'है',
]);
const CONSTRAINT =
  /\b(spicy|mild|veg|vegetarian|vegan|jain|non-?veg|cheap|under|below|within|minutes?|mins?|light|heavy|dessert|sweet|dinner|lunch|breakfast|snack|healthy|budget|rating|rated|fast|quick|egg|eggetarian)\b|[₹\d]/i;
const REFERENTIAL =
  /\b(make it|make that|same|that one|this one|one more|another|add one|swap|replace|change it|again|instead|the other|less spicy|more spicy)\b/i;

export function buildLexicon(seed) {
  const words = new Set();
  const add = (s) =>
    String(s ?? '')
      .toLowerCase()
      .split(/[^a-z]+/)
      .forEach((w) => w.length > 2 && !STOP.has(w) && words.add(w));
  seed.dishes.forEach((d) => add(d.name));
  seed.restaurants.forEach((r) => {
    add(r.cuisine);
    add(r.name);
  });
  return words;
}
const tokens = (t) =>
  String(t)
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}₹']+/u) // \p{M}: Hindi vowel signs belong to the word
    .filter(Boolean);

/** The same three questions in English, Hinglish and Hindi. */
const ASK = {
  en: {
    empty: 'What would you like to eat?',
    noCart: "Your cart is empty right now, so I'm not sure what to change. What would you like to order?",
    vague:
      'Happy to help! What are you in the mood for: a cuisine or dish, a budget, or a spice level? (Your diet and allergens are already applied.)',
  },
  hinglish: {
    empty: 'Kya khaana hai aaj?',
    noCart: 'Abhi aapka cart khaali hai. Kya order karna hai?',
    vague:
      'Zaroor! Aaj kya mood hai: koi dish ya cuisine, budget, ya kitna spicy? (Aapki diet aur allergies pehle se lagi hain.)',
  },
  hi: {
    empty: 'आज क्या खाना है?',
    noCart: 'अभी आपका कार्ट खाली है। क्या ऑर्डर करना है?',
    vague: 'ज़रूर! आज क्या मन है: कोई डिश, बजट, या कितना तीखा? (आपकी डाइट और एलर्जी पहले से लागू हैं।)',
  },
};
const HINGLISH =
  /\b(kuch|khana|khaana|khilao|mujhe|bhookh|chahiye|accha|acha|dedo|dikhao|kya|karo|kardo|hai|yaar|bhai)\b/i;
export const languageOf = (t) => (/[\u0900-\u097F]/.test(t) ? 'hi' : HINGLISH.test(t) ? 'hinglish' : 'en');

const REPEAT = /\b(usual|again|same|repeat|re-?order|last time|last order|phir se|wahi|wohi)\b/i;
const SUGGEST =
  /\b(suggest|suggestions?|recommend|what should i|what can i|kya khau|kya khaun|kya khaoon)\b/i;

/** Returns a single clarifying question, or null to proceed to the model. */
const NON_FOOD =
  /\b(cancel|track|status|where is|cart|my order|order id|refund|total|how much|eta|undo|remove|clear)\b/i;
export function needsClarification({ text, cartEmpty, lexicon, hasOrders = false }) {
  if (NON_FOOD.test(text)) return null;
  if (hasOrders && REPEAT.test(text)) return null; // the model knows the past orders
  if (SUGGEST.test(text)) return null; // the model suggests for the time of day
  const toks = tokens(text);
  const ask = ASK[languageOf(text)];
  if (!toks.length) return ask.empty;
  const hasFood = toks.some((t) => lexicon.has(t)) || CONSTRAINT.test(text);
  if (REFERENTIAL.test(text) && cartEmpty && !hasFood) return ask.noCart;
  const meaningful = toks.filter((t) => !STOP.has(t));
  if (!hasFood && meaningful.length <= 1) return ask.vague;
  return null;
}
