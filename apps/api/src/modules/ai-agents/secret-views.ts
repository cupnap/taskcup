// Readings of a text in the simple encodings a credential takes in HTTP bodies, logs and answers.
// Every reading is produced by fixed expressions in one pass; a budget bounds the total work per text.

export class ScanBudgetExceeded extends Error {
  constructor() { super('The secret check exceeded its work limit'); }
}

export class ScanBudget {
  private left: number;
  constructor(textLength: number) { this.left = 256 * textLength + 65_536; }

  spend(units: number) {
    this.left -= units;
    if (this.left < 0) throw new ScanBudgetExceeded();
  }
}

const decoder = new TextDecoder('utf-8');
const utf8 = (bytes: Uint8Array) => decoder.decode(bytes);
const maxDepth = 2;
const maxForms = 12;
const jsonEscapes: Record<string, string> = {'"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t'};
const htmlNames: Record<string, string> = {amp: '&', lt: '<', gt: '>', quot: '"', apos: '\''};

// NUL bytes separate the characters of ASCII text in UTF-16.
const stripInvisible = (text: string) => text.replace(/[\u0000\u00ad\u200b-\u200d\u2060\ufeff]/g, '');

const jsonUnescape = (text: string) => !text.includes('\\') ? text :
  text.replace(/\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g, (_, code: string | undefined, char: string | undefined) =>
    code ? String.fromCharCode(parseInt(code, 16)) : jsonEscapes[char!]!);

const htmlUnescape = (text: string) => !text.includes('&') ? text :
  text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g,
    (match, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name) return htmlNames[name]!;
      const code = decimal ? parseInt(decimal, 10) : parseInt(hex!, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });

const percentOnce = (text: string) => text.replace(/(?:%[0-9a-fA-F]{2})+/g, run => utf8(Buffer.from(run.replace(/%/g, ''), 'hex')));

function percentDecode(text: string) {
  let current = text;
  for (let pass = 0; pass < 3 && /%[0-9a-fA-F]{2}/.test(current); pass++) current = percentOnce(current);
  return current;
}

const formDecode = (text: string) => text.includes('+') ? percentDecode(text.replace(/\+/g, ' ')) : text;
const composed = (text: string) => text.normalize('NFC');
const transforms = [stripInvisible, jsonUnescape, htmlUnescape, percentDecode, formDecode, composed];

function unescaped(text: string, budget: ScanBudget) {
  const forms = [text];
  for (const transform of transforms) {
    for (const form of forms.slice()) {
      if (forms.length >= maxForms) return forms;
      const next = transform(form);
      budget.spend(form.length);
      if (next !== form && !forms.includes(next)) forms.push(next);
    }
  }
  return forms;
}

function* base64Segments(text: string, budget: ScanBudget) {
  for (const [run] of text.matchAll(/[A-Za-z0-9+/_-]+(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/_-]+)*/g)) {
    const clean = run.replace(/\s+/g, '');
    // Four starting characters cover a value at any byte offset of the encoded data.
    for (let offset = 0; offset < 4 && clean.length - offset >= 4; offset++) {
      const bytes = Buffer.from(clean.slice(offset), 'base64');
      budget.spend(bytes.length);
      if (bytes.length >= 3) yield utf8(bytes);
    }
  }
}

// Lines of xxd, od and hexdump: an offset, the bytes and sometimes the same bytes as text.
const dumpBytes = (text: string) => text.replace(
  /(?<!\S)[0-9a-fA-F]{6,16}:?[ \t]+((?:[0-9a-fA-F]{2})+(?:[ \t]{1,2}(?:[0-9a-fA-F]{2})+)*)(?![0-9a-fA-F])(?:[ \t]{2}.*)?/g, '$1');

function* hexSegments(text: string, budget: ScanBudget) {
  for (const source of new Set([text, dumpBytes(text)]))
    for (const [run] of source.matchAll(/(?:(?:0x|\\x|%)?[0-9a-fA-F]+(?:[ \t]*\r?\n[ \t]*|[ \t:,.-]{0,2}))+/g)) {
      const digits = run.replace(/0x|\\x|[^0-9a-fA-F]/g, '');
      for (let offset = 0; offset < 2 && digits.length - offset >= 6; offset++) {
        const bytes = Buffer.from(digits.slice(offset, digits.length - (digits.length - offset) % 2), 'hex');
        budget.spend(bytes.length);
        yield utf8(bytes);
      }
    }
}

function collect(text: string, depth: number, budget: ScanBudget, visit: (view: string) => boolean): boolean {
  const forms = unescaped(text, budget);
  for (const form of forms) {
    budget.spend(2 * form.length);
    if (visit(form)) return true;
  }
  if (depth >= maxDepth) return false;
  for (const form of forms) {
    for (const segment of base64Segments(form, budget)) if (collect(segment, depth + 1, budget, visit)) return true;
    for (const segment of hexSegments(form, budget)) if (collect(segment, depth + 1, budget, visit)) return true;
  }
  return false;
}

// Calls visit for each reading until it returns true; the first reading is the text itself.
export function someView(text: string, budget: ScanBudget, visit: (view: string) => boolean) {
  return collect(text, 0, budget, visit);
}
