// Markdown a document has no place for stays in it as the text it was typed as: a table, a checklist, struck text, a line break of HTML.
// Escaped like any other text it would stop working where it came from, so it is written back as typed.
const typed: [RegExp, string][] = [[/\\(<br\s*\/?)\\>/giu, '$1>'], [/\\~\\~(?=[^\s~])([^~\n]{0,1000}[^\s~\\])\\~\\~/gu, '~~$1~~']];
const delimiterRow = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u;
const bar = /(?<!\\)\|/gu;
const columns = (row: string) => row.trim().replace(/^\||(?<!\\)\|$/gu, '').split(bar).length;
const breakEnd = /(?<!\\)(?:\\\\)*\\$/u;

export const typedText = (escaped: string) => typed.reduce((text, [pattern, written]) => text.replace(pattern, written), escaped);

export const typedCheckbox = (item: string) => item.replace(/^\\\[([ xX])\\\](?=\s|$)/u, '[$1]');

// https://github.github.com/gfm/#tables-extension-: a row of dashes under a row with as many cells begins a table, which ends with the
// paragraph. Its rows are lines of their own, without the sign of a line break, and an escaped bar belongs to its cell, even in code.
// Returns the lines and the place of that row.
export function typedTable(lines: string[]): {lines: string[]; dashes: number} {
  const plain = lines.map((line) => (breakEnd.test(line) ? line.slice(0, -1) : line).replaceAll('\\\\|', '\\|'));
  const dashes = plain.findIndex((line, index) => index > 0 && delimiterRow.test(line) && [line, plain[index - 1]!].some((row) => row.search(bar) >= 0)
    && columns(line) === columns(plain[index - 1]!));
  return dashes < 0 ? {lines, dashes} : {lines: lines.map((line, index) => index >= dashes - 2 ? plain[index]! : line), dashes};
}
