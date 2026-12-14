import { markdownToDocument } from './markdown-in';
import type { RichDocument } from './model';

const maxEntries = 2000;
const maxCharacters = 8_000_000;
const cache = new Map<string, RichDocument>();
let characters = 0;

export function readLegacyMarkdown(text: string): RichDocument {
  const hit = cache.get(text);
  if (hit) {
    cache.delete(text);
    cache.set(text, hit);
    return hit;
  }
  const document = markdownToDocument(text);
  cache.set(text, document);
  characters += text.length;
  for (const [key] of cache) {
    if (cache.size <= maxEntries && characters <= maxCharacters) break;
    cache.delete(key);
    characters -= key.length;
  }
  return document;
}
