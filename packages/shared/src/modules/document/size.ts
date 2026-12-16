import type { RichDocument } from './model';
import { nodes } from './walk';

export function utf8Length(text: string) {
  let length = text.length;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) continue;
    if (code < 0x800) length += 1;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 2;
        index++;
        continue;
      }
      length += 2;
    } else length += 2;
  }
  return length;
}

export const documentByteLength = (document: unknown) => utf8Length(JSON.stringify(document));

// The limit covers authored text nodes. Layout separators and resolved display labels
// belong to projections, so they do not depend on the reader or the rendering format.
export const normalizeDocumentText = (text: string) => text.replace(/\r\n?/g, '\n');
export function characterLength(text: string) {
  let length = 0;
  for (let offset = 0; offset < text.length; length++)
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1;
  return length;
}

export function clipCharacters(text: string, limit: number) {
  let end = 0;
  for (const character of text) {
    if (limit-- === 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

export function documentTextLength(document: RichDocument) {
  let length = 0;
  for (const node of nodes(document)) if (node.type === 'text' && node.text)
    length += characterLength(normalizeDocumentText(node.text));
  return length;
}
