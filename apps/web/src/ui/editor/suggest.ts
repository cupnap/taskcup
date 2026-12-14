import { Extension, type Editor, type Range } from '@tiptap/core';
import { PluginKey } from '@tiptap/pm/state';
import Suggestion, { exitSuggestion, type SuggestionProps } from '@tiptap/suggestion';

export type SuggestKind = 'slash' | 'mention' | 'emoji';
export type SuggestState = {
  kind: SuggestKind;
  query: string;
  items: unknown[];
  loading: boolean;
  index: number;
  rect: DOMRect | null;
  range: Range;
};
export type SuggestSource = {
  items: (kind: SuggestKind, query: string, signal: AbortSignal) => unknown[] | Promise<unknown[]>;
  choose: (kind: SuggestKind, item: unknown, range: Range, editor: Editor) => void;
  show: (state: SuggestState | undefined) => void;
  current: () => SuggestState | undefined;
};

export const suggestKeys: Record<SuggestKind, PluginKey> = {
  slash: new PluginKey('rt-slash'),
  mention: new PluginKey('rt-mention'),
  emoji: new PluginKey('rt-emoji'),
};
const chars: Record<SuggestKind, string> = {slash: '/', mention: '@', emoji: ':'};

export const consumedKeys = new WeakSet<Event>();

export function moveIndex(index: number, count: number, step: 1 | -1) {
  return count ? (index + step + count) % count : 0;
}

export function closeSuggestion(editor: Editor, kind: SuggestKind) {
  exitSuggestion(editor.view, suggestKeys[kind]);
}

export const Suggestions = Extension.create<{source?: SuggestSource; kinds: SuggestKind[]}>({
  name: 'rtSuggestions',
  addOptions() {
    return {source: undefined, kinds: ['slash', 'mention', 'emoji']};
  },
  addProseMirrorPlugins() {
    const source = this.options.source;
    if (!source) return [];
    return this.options.kinds.map((kind) => Suggestion({
      editor: this.editor,
      pluginKey: suggestKeys[kind],
      char: chars[kind],
      allowedPrefixes: kind === 'emoji' ? [' ', '('] : null,
      allowSpaces: kind === 'mention',
      minQueryLength: kind === 'emoji' ? 2 : 0,
      debounce: kind === 'mention' ? 120 : 0,
      allow: ({state, range}) => {
        const $from = state.doc.resolve(range.from);
        if ($from.parent.type.spec.code) return false;
        if (kind === 'slash') {
          const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '￼');
          return before === '' || /\s$/.test(before);
        }
        if (kind === 'mention') {
          const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset, undefined, '￼');
          return before === '' || /[\s(]/.test(before);
        }
        return true;
      },
      items: ({query, signal}) => source.items(kind, query, signal),
      command: ({editor, range, props}) => source.choose(kind, props, range, editor),
      render: () => {
        const publish = (props: SuggestionProps, keep: boolean) => {
          const previous = source.current();
          source.show({
            kind, query: props.query, items: props.items, loading: props.loading,
            index: keep && previous?.kind === kind && previous.query === props.query ? Math.min(previous.index, Math.max(0, props.items.length - 1)) : 0,
            rect: props.clientRect?.() ?? null, range: props.range,
          });
        };
        return {
          onStart: (props) => publish(props, false),
          onUpdate: (props) => publish(props, true),
          onExit: () => {
            if (source.current()?.kind === kind) source.show(undefined);
          },
          onKeyDown: ({event}) => {
            const state = source.current();
            if (!state || state.kind !== kind) return false;
            if (event.key === 'Escape') {
              consumedKeys.add(event);
              source.show(undefined);
              return true;
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              source.show({...state, index: moveIndex(state.index, state.items.length, event.key === 'ArrowDown' ? 1 : -1)});
              return true;
            }
            if ((event.key === 'Enter' || event.key === 'Tab') && state.items.length) {
              source.choose(kind, state.items[state.index], state.range, this.editor);
              return true;
            }
            if (event.key === 'Enter' && kind !== 'mention') return false;
            return event.key === 'Enter' && state.loading;
          },
        };
      },
    }));
  },
});
