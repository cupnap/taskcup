import type MarkdownIt from 'markdown-it';

type StateInline = Parameters<MarkdownIt['inline']['tokenize']>[0];
type Memo = StateInline & {backticks: Record<number, number>; backticksScanned: boolean; backticksFrom?: number};

// markdown-it's own rule trusts a "no closer" memo written by a scan that started after this opener
// (a link label scan skips ahead), so a code span after an unclosed "[" was read as plain text.
export function backticks(inline: StateInline, silent: boolean) {
  const state = inline as Memo;
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x60) return false;
  const max = state.posMax;
  let pos = start + 1;
  while (pos < max && state.src.charCodeAt(pos) === 0x60) pos++;
  const marker = state.src.slice(start, pos);
  const known = state.backticksScanned && start >= (state.backticksFrom ?? Infinity);
  if (!known || (state.backticks[marker.length] ?? 0) > start) {
    let end = pos;
    for (let open = state.src.indexOf('`', end); open !== -1; open = state.src.indexOf('`', end)) {
      end = open + 1;
      while (end < max && state.src.charCodeAt(end) === 0x60) end++;
      if (end - open === marker.length) {
        if (!silent) {
          const token = state.push('code_inline', 'code', 0);
          token.markup = marker;
          token.content = state.src.slice(pos, open).replace(/\n/g, ' ').replace(/^ (.+) $/, '$1');
        }
        state.pos = end;
        return true;
      }
      state.backticks[end - open] = open;
    }
    state.backticksScanned = true;
    state.backticksFrom = Math.min(state.backticksFrom ?? start, start);
  }
  if (!silent) state.pending += marker;
  state.pos += marker.length;
  return true;
}
