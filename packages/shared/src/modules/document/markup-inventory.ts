const invisible = /[\p{Cf}\u0000-\u0008\u000e-\u001f\u007f]/gu;

// What a reader finds in a text in any markup: its words in order, and how much of every element, link and picture it has.
export class MarkupInventory {
  readonly parts = new Map<string, number>();
  private words = '';
  // Characters and pictures outside code: code takes no emphasis of its own.
  private styled = 0;

  add(kind: string, amount = 1) {
    if (amount > 0) this.parts.set(kind, (this.parts.get(kind) ?? 0) + amount);
  }

  write(text: string, inCode = false) {
    const value = text.replace(invisible, '');
    this.words += value;
    if (!inCode) this.styled += value.replace(/\s/gu, '').length;
  }

  space() {
    this.words += ' ';
  }

  picture() {
    this.add('image');
    this.styled++;
  }

  // How much an element covers is told at its end from the place where it began.
  mark() {
    return {styled: this.styled, words: this.words.length};
  }

  since(from: ReturnType<MarkupInventory['mark']>) {
    return this.words.slice(from.words).replace(/\s+/gu, ' ').trim();
  }

  cover(kind: string, from: ReturnType<MarkupInventory['mark']>) {
    const styled = this.styled - from.styled;
    this.add(kind, styled || (this.words.slice(from.words).trim() ? 1 : 0));
  }

  // The kinds the copy has less of than the source. `text` stands for words the copy dropped or ran together.
  missingIn(copy: MarkupInventory) {
    const missing = [...this.parts].filter(([kind, amount]) => amount > (copy.parts.get(kind) ?? 0)).map(([kind]) => kind);
    return this.wordsIn(copy) ? missing : [...missing, 'text'];
  }

  private wordsIn(copy: MarkupInventory) {
    let at = 0;
    let gap = false;
    for (const char of this.words.trim()) {
      if (/\s/u.test(char)) {
        gap = true;
        continue;
      }
      const next = copy.words.indexOf(char, at);
      if (next < 0 || gap && !/\s/u.test(copy.words.slice(at, next))) return false;
      gap = false;
      at = next + char.length;
    }
    return true;
  }
}

// Both texts name an address in full, from the place their tracker opens relative ones.
export type FullAddress = (href: string) => string;
export function linkAddress(href: string, full?: FullAddress) {
  try {
    return new URL(full ? full(href.trim()) : href.trim(), 'https://taskcup.invalid').href;
  } catch {
    return href;
  }
}

export const codeText = (text: string) => text.replace(/\r\n?/g, '\n').replace(invisible, '').trimEnd();
