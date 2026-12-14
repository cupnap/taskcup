// A forgiving XML tokenizer: documents are read even when their markup is cut short or invalid.
const token = /<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<!--([\s\S]*?)(?:-->|$)|<\?[\s\S]*?(?:\?>|$)|<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)[^>]*>|<(\/?)([^\s/>]+)([^>]*)>|([^<]+)/g;
const attribute = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;

// Past the last ">" no tag can close: what follows is text of a part cut short, read without looking
// for the end of every "<" in it.
export function* tokens(xml) {
  const end = xml.lastIndexOf('>')+1;
  yield* xml.slice(0,end).matchAll(token);
  for (const text of xml.slice(end).split('<')) if (text) yield [text,undefined,undefined,undefined,undefined,undefined,text];
}

function* pairs(rest) {
  for (const [,name,double,single] of rest.matchAll(attribute)) {
    const value = double ?? single;
    if (value!==undefined) yield [name,value];
  }
}

// Open elements by name: a closing tag that closes nothing is skipped without a walk through the stack.
export class OpenElements {
  #stack = [];
  #count = new Map();

  constructor(nameOf) { this.nameOf = nameOf; }

  at(index) { return this.#stack.at(index); }

  push(element) {
    const name = this.nameOf(element);
    this.#stack.push(element);
    this.#count.set(name,(this.#count.get(name) ?? 0)+1);
  }

  // The elements a closing tag closes, innermost first.
  close(name) {
    const closed = [];
    if (!this.#count.get(name)) return closed;
    for (;;) {
      const element = this.#stack.pop();
      const own = this.nameOf(element);
      this.#count.set(own,this.#count.get(own)-1);
      closed.push(element);
      if (own===name) return closed;
    }
  }
}
const entities = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};

export function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,(match,dec,hex,name)=>{
    const code = dec ? Number(dec) : hex ? parseInt(hex,16) : undefined;
    if (code!==undefined) return code>0 && code<0x110000 ? String.fromCodePoint(code) : ' ';
    return entities[name] ?? match;
  });
}

export const localName = name => name.slice(name.lastIndexOf(':')+1);

// Attributes by local name. Names that several namespaces share (text:id and xml:id) are read with attributeValues.
export function attributes(rest) {
  const found = new Map();
  for (const [name,value] of pairs(rest)) found.set(localName(name),decodeEntities(value));
  return found;
}

export function attributeValues(rest,name) {
  const values = [];
  for (const [key,value] of pairs(rest)) if (localName(key)===name) values.push(decodeEntities(value));
  return values;
}

export const off = new Set(['0','false','off']);

// Namespace declarations of a start tag by prefix ('' for the default namespace).
export function declarations(rest) {
  const found = new Map();
  if (!rest.includes('xmlns')) return found;
  for (const [name,value] of pairs(rest)) {
    if (name==='xmlns' || name.startsWith('xmlns:')) found.set(name.slice(6),decodeEntities(value));
  }
  return found;
}

export const prefixOf = name => name.includes(':') ? name.slice(0,name.indexOf(':')) : '';

// The namespace of the root element decides what a part is, not words that occur in it.
export function rootNamespace(xml) {
  for (const [,,,closing,name,rest] of tokens(xml)) {
    if (name===undefined || closing) continue;
    return declarations(rest).get(prefixOf(name)) ?? '';
  }
  return '';
}
