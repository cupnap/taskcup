import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';
import {join, relative} from 'node:path';
import {test} from 'node:test';

const root = new URL('../', import.meta.url).pathname;
const files = (directory, accept) => readdirSync(directory).flatMap(name => {
  const path = join(directory, name);
  if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : files(path, accept);
  return accept(path) ? [path] : [];
});
const literal = /'((?:[^'\\\n]|\\.)*)'/g;
const literals = source => [...source.matchAll(literal)].map(([, value]) => value.replace(/\\(.)/g, '$1'));
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sourceLiterals = paths => paths.flatMap(path => literals(readFileSync(path, 'utf8')));
const webMessages = sourceLiterals(files(join(root, 'apps/web/src'), path => /messages\.tsx?$/.test(path)));
const serverPages = sourceLiterals(files(join(root, 'apps/api/src'), path => path.endsWith('.ts') && !path.endsWith('.test.ts')));
const templates = webMessages
  .filter(text => /\{\w+\}/.test(text) && text.replace(/\{\w+\}|[^\p{L}]/gu, '').length >= 3)
  .map(text => new RegExp('^' + text.split(/\{\w+\}/).map(escape).join('.+') + '$', 'u'));
const produced = name => [...webMessages, ...serverPages].some(text => text.includes(name)) || templates.some(template => template.test(name));
const helpers = files(join(root, 'e2e'), path => path.endsWith('.ts') && !path.endsWith('.spec.ts'))
  .map(path => readFileSync(path, 'utf8')).join('\n');
const selector = /getByRole\(\s*'(listbox|dialog|region|navigation|tablist|tab|menu|menuitem|heading|group|alertdialog|search|form|toolbar|status)'\s*,\s*\{\s*name\s*:\s*'((?:[^'\\\n]|\\.)*)'/g;

test('e2e accessible names of interface landmarks come from the interface messages', () => {
  const stale = [];
  for (const path of files(join(root, 'e2e'), file => file.endsWith('.spec.ts'))) {
    const source = readFileSync(path, 'utf8');
    for (const match of source.matchAll(selector)) {
      const name = match[2].replace(/\\(.)/g, '$1');
      const absent = /^[^;]*?\)\s*\)\.toHaveCount\(0\)/.test(source.slice(match.index + match[0].length));
      const typed = literals(source).some(text => text !== name && text.includes(name));
      const defined = absent || typed || source.split("'" + match[2] + "'").length > 2 || helpers.includes("'" + match[2] + "'");
      if (defined || produced(name)) continue;
      const line = source.slice(0, match.index).split('\n').length;
      stale.push(relative(root, path) + ':' + line + ' ' + match[1] + ' «' + name + '»');
    }
  }
  assert.deepEqual(stale, [], 'A spec selects an interface landmark by a name that no messages.ts entry produces');
});
