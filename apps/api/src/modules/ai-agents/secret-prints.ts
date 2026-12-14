import {randomInt} from 'node:crypto';

// Two polynomial hashes modulo primes below 2^26: every product stays exact in a double.
const moduli = [67108859, 67108837] as const;
const anchorLength = 8;

export type PrintKey = readonly [number, number];
export type Print = {length: number; anchor: number; full: number};

export const newPrintKey = (): PrintKey => [randomInt(65536, moduli[0] - 1), randomInt(65536, moduli[1] - 1)];

class Powers {
  private readonly tables: [number[], number[]] = [[1], [1]];
  constructor(private readonly key: PrintKey) {}

  get(index: 0 | 1, length: number) {
    const table = this.tables[index];
    while (table.length <= length) table.push(table.at(-1)! * this.key[index] % moduli[index]);
    return table[length]!;
  }
}

class Prefix {
  readonly first: Int32Array;
  readonly second: Int32Array;

  constructor(text: string, key: PrintKey) {
    this.first = new Int32Array(text.length + 1);
    this.second = new Int32Array(text.length + 1);
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index) + 1;
      this.first[index + 1] = (this.first[index]! * key[0] + code) % moduli[0];
      this.second[index + 1] = (this.second[index]! * key[1] + code) % moduli[1];
    }
  }

  hash(start: number, length: number, powers: Powers) {
    const first = ((this.first[start + length]! - this.first[start]! * powers.get(0, length) % moduli[0]) % moduli[0] + moduli[0]) % moduli[0];
    const second = ((this.second[start + length]! - this.second[start]! * powers.get(1, length) % moduli[1]) % moduli[1] + moduli[1]) % moduli[1];
    return first * moduli[1] + second;
  }
}

export function printOf(value: string, key: PrintKey): Print {
  const prefix = new Prefix(value, key);
  const powers = new Powers(key);
  return {length: value.length, anchor: prefix.hash(0, Math.min(anchorLength, value.length), powers), full: prefix.hash(0, value.length, powers)};
}

// Both the stored and the composed Unicode forms of a value are matched.
export const valuePrints = (value: string, key: PrintKey) =>
  [...new Set([value, value.normalize('NFC')])].map(form => encodePrint(printOf(form, key)));

export const encodePrint = ({length, anchor, full}: Print) => [length, anchor, full].map(part => part.toString(36)).join('.');

export function decodePrint(encoded: string): Print | null {
  const [length, anchor, full, ...rest] = encoded.split('.').map(part => parseInt(part, 36));
  if (rest.length || ![length, anchor, full].every(part => Number.isSafeInteger(part) && part! >= 0) || length! < 1) return null;
  return {length: length!, anchor: anchor!, full: full!};
}

export type PrintEntry<T> = {print: Print; value: T};
export type PrintSpan<T> = {start: number; end: number; value: T; ambiguous: boolean};
export type Work = {spend(units: number): void};

// One pass per view: an 8-character anchor selects candidates, short values are checked by their own length.
export class PrintIndex<T> {
  // Candidates of one anchor, longest first.
  private readonly anchors = new Map<number, PrintEntry<T>[]>();
  private readonly short = new Map<number, Map<number, T>>();
  private readonly powers: Powers;

  constructor(private readonly key: PrintKey, entries: readonly PrintEntry<T>[]) {
    this.powers = new Powers(key);
    for (const entry of entries) {
      const {length, anchor, full} = entry.print;
      if (length < anchorLength) {
        const group = this.short.get(length) ?? new Map<number, T>();
        if (!group.has(full)) group.set(full, entry.value);
        this.short.set(length, group);
      } else {
        const list = this.anchors.get(anchor) ?? [];
        if (!list.some(({print}) => print.length === length && print.full === full)) list.push(entry);
        this.anchors.set(anchor, list);
      }
    }
    for (const list of this.anchors.values()) list.sort((a, b) => b.print.length - a.print.length);
  }

  get empty() { return !this.anchors.size && !this.short.size; }

  some(text: string, work: Work) {
    return this.scan(text, work, () => true);
  }

  // Overlapping matches form one span, so the result never outgrows the text.
  spans(text: string, work: Work): PrintSpan<T>[] {
    const found: PrintSpan<T>[] = [];
    this.scan(text, work, (start, length, value) => {
      const last = found.at(-1);
      if (last && start >= last.start && start < last.end) {
        last.end = Math.max(last.end, start + length);
        last.ambiguous = true;
      } else found.push({start, end: start + length, value, ambiguous: false});
      return false;
    });
    found.sort((a, b) => a.start - b.start);
    const merged: PrintSpan<T>[] = [];
    for (const span of found) {
      const last = merged.at(-1);
      if (last && span.start < last.end) {
        last.end = Math.max(last.end, span.end);
        last.ambiguous = true;
      } else merged.push(span);
    }
    return merged;
  }

  // Visits the two longest matches at a position at most: the longest sets the extent, the second makes it ambiguous.
  private scan(text: string, work: Work, visit: (start: number, length: number, value: T) => boolean) {
    if (this.empty) return false;
    const prefix = new Prefix(text, this.key);
    if (this.anchors.size) for (let start = 0; start + anchorLength <= text.length; start++) {
      const candidates = this.anchors.get(prefix.hash(start, anchorLength, this.powers));
      if (!candidates) continue;
      let matches = 0;
      for (const {print, value} of candidates) {
        work.spend(1);
        if (start + print.length > text.length || prefix.hash(start, print.length, this.powers) !== print.full) continue;
        if (visit(start, print.length, value)) return true;
        if (++matches === 2) break;
      }
    }
    for (const [length, group] of this.short) for (let start = 0; start + length <= text.length; start++) {
      const value = group.get(prefix.hash(start, length, this.powers));
      if (value !== undefined && visit(start, length, value)) return true;
    }
    return false;
  }
}
