import { fitBlocks } from './fit';
import { cleanText } from './inline';
import { documentVersion, type RichDocument } from './model';
import { WikiBlocks } from './wiki-blocks';

export { documentToWiki } from './wiki-out';

const both = (open: RegExp, close: RegExp) => ({test: (text: string) => open.test(text) && close.test(text)});
const wikiSignals = [
  /^[ \t]*h[1-6]\.[ \t]+\S/m,
  /^[ \t]*bq\.[ \t]+\S/m,
  /^[ \t]*\{(?:code|noformat)(?::[^}\n]*)?\}/m,
  both(/\{(?:quote|panel|info|note|warning|tip|expand)(?::[^}\n]*)?\}/, /\{(?:quote|panel|info|note|warning|tip|expand)\}/),
  both(/\{color:[^}\n]+\}/, /\{color\}/),
  /^[ \t]*\|\|[^|\n]+\|\|/m,
  /\[[^\]|\n]+\|(?:https?:\/\/|mailto:|\/|#|[A-Z][A-Z0-9_]*-\d+)[^\]\n]*\]/,
  /\[~[^\]\s]+\]/,
];
const markdownSignals = [
  /^[ \t]{0,3}(?:```|~~~)/m,
  /^[ \t]{0,3}#{1,6}[ \t]+\S/m,
  /\*\*[^*\n]+\*\*/,
  /\[[^\]\n]*\]\([^)\s]*\)/,
  /^[ \t]{0,3}>[ \t]/m,
  /^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*\|/m,
];

export function looksLikeWiki(text: string): boolean {
  const sample = text.length > 20000 ? text.slice(0, 20000) : text;
  const wiki = wikiSignals.filter((signal) => signal.test(sample)).length;
  return wiki > 0 && wiki > markdownSignals.filter((signal) => signal.test(sample)).length;
}

export function wikiToDocument(wiki: string): RichDocument {
  const source = cleanText(wiki);
  return {type: 'doc', version: documentVersion, content: fitBlocks(new WikiBlocks(source).parse(0, source.length, 0))};
}
