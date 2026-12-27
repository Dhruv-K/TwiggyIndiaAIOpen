// npm run readme -- https://your-app.vercel.app
// Writes the live address and the newest evaluation tables into README.md. Safe to run again after each evaluation.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const file = (path) => new URL(`../${path}`, import.meta.url);
let readme = readFileSync(file('README.md'), 'utf8');

const url = process.argv[2]?.replace(/\/+$/, '');
if (url) {
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) {
    console.error('Give the address only, for example: npm run readme -- https://your-app.vercel.app');
    process.exit(1);
  }
  const old = /\*\*Live app:\*\* (\S+)/.exec(readme)[1];
  readme = readme.replaceAll(old, url);
}
for (const [name, path] of [
  ['eval', 'eval/results/gemini/latest.md'],
  ['adversarial', 'eval/results/adversarial/latest.md'],
]) {
  if (!existsSync(file(path))) continue;
  const table = readFileSync(file(path), 'utf8').trim();
  readme = readme.replace(
    new RegExp(`(<!-- ${name}:start -->)[\\s\\S]*?(<!-- ${name}:end -->)`),
    (_, start, end) => `${start}\n\n${table}\n\n${end}`,
  );
}
writeFileSync(file('README.md'), readme);
console.log(
  readme.includes('TODO')
    ? 'README updated. A TODO is still left: run it with your live address.'
    : 'README updated.',
);
