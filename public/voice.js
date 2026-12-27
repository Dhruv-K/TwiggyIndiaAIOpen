// Voice ordering with the browser's own speech engine: no key, no audio sent to our server.
// A spoken message goes through the same path as a typed one, so a spoken "yes" faces the same checks.
const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
export const canListen = Boolean(Recognition);

/** Text as it should be read out: "₹250" becomes "250 rupees", symbols are skipped. */
export const spoken = (text) =>
  text
    .replace(/₹\s*([\d,]+)/g, '$1 rupees')
    .replace(/[*_#`]|\p{Extended_Pictographic}/gu, '')
    .slice(0, 600);

/** Listens once. `onText` gets the final words, `onEnd` always runs, with a message if something went wrong. */
export function listen({ lang, onText, onEnd }) {
  globalThis.speechSynthesis?.cancel(); // do not record our own voice
  const r = new Recognition();
  let problem = 'I did not hear anything. Please try again.';
  r.lang = lang;
  r.interimResults = false;
  r.onresult = (e) => {
    problem = '';
    onText(e.results[0][0].transcript);
  };
  r.onerror = (e) => {
    if (e.error === 'not-allowed') problem = 'Please allow the microphone for this site to use voice.';
    if (e.error === 'aborted') problem = '';
  };
  r.onend = () => onEnd(problem);
  r.start();
  return () => r.abort();
}

export function speak(text) {
  if (!globalThis.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(spoken(text));
  u.lang = /[\u0900-\u097F]/.test(text) ? 'hi-IN' : 'en-IN';
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}
