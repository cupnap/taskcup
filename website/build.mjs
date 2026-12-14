// Builds the static website in docs/ from website/text: node website/build.mjs
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {developmentPage} from './development.mjs';
import {homePage} from './home.mjs';
import {blob, folder, languages, repo, shapes, site} from './layout.mjs';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));

// Every language has exactly the structure, links and markup of the English text.
function checkShape(text, sample, where) {
  if (typeof sample === 'string') {
    const tokens = value => (value.match(/<[^>]+>|\{\w+\}/g) ?? []).sort().join();
    if (typeof text !== 'string' || !text.trim() || tokens(text) !== tokens(sample)) throw Error(`Check the text at ${where}`);
    return;
  }
  if (!text || String(Object.keys(text)) !== String(Object.keys(sample))) throw Error(`Check the structure at ${where}`);
  for (const key of Object.keys(sample)) checkShape(text[key], sample[key], `${where}.${key}`);
}

function read(language, sample) {
  const raw = readFileSync(path(`text/${language}.json`), 'utf8');
  const text = JSON.parse(raw);
  if (sample) checkShape(text, sample, language);
  return JSON.parse(raw.replaceAll('{blob}', blob).replaceAll('{repo}', repo));
}

function write(file, content) {
  mkdirSync(dirname(path('../docs/' + file)), {recursive: true});
  writeFileSync(path('../docs/' + file), content);
}

const json = file => JSON.parse(readFileSync(path(file), 'utf8'));
const english = json('text/en.json');
const facts = json('development.json');
// A draft build shows the languages whose texts are complete: node website/build.mjs en ru
const wanted = process.argv.slice(2);
for (const language of wanted.length ? wanted : Object.keys(languages)) {
  const text = read(language, english);
  write(folder(language) + 'index.html', homePage(language, text));
  write(folder(language) + 'development/index.html', developmentPage(language, text, facts));
}
write('icon.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#0f3d31"/>${shapes}</svg>\n`);
write('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${['', 'development/'].flatMap(section => Object.keys(languages).map(code => `  <url><loc>${site}${folder(code)}${section}</loc></url>`)).join('\n')}
</urlset>
`);
