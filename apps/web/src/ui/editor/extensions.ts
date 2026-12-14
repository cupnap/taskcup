import { Extension, type AnyExtension } from '@tiptap/core';
import { Placeholder } from '@tiptap/extensions';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { CodeBlockView } from './nodes/CodeBlockView';
import { ExpandView } from './nodes/ExpandView';
import { MediaView, type MediaOptions } from './nodes/MediaView';
import { schemaExtensions, type SchemaOptions } from './schema';
import { Suggestions, type SuggestSource } from './suggest';

export type EditorSetup = SchemaOptions & MediaOptions & {
  placeholder?: string;
  source?: SuggestSource;
  link?: () => void;
  submit?: () => void;
};

const Hotkeys = Extension.create<{link?: () => void; submit?: () => void}>({
  name: 'rtHotkeys',
  addOptions() {
    return {link: undefined, submit: undefined};
  },
  addKeyboardShortcuts() {
    return {
      'Mod-k': () => {
        this.options.link?.();
        return Boolean(this.options.link);
      },
      'Mod-Enter': () => {
        this.options.submit?.();
        return Boolean(this.options.submit);
      },
    };
  },
});

function withView(extension: AnyExtension, setup: EditorSetup): AnyExtension {
  switch (extension.name) {
  case 'codeBlock': return extension.extend({addNodeView: () => ReactNodeViewRenderer(CodeBlockView)});
  case 'expand': case 'nestedExpand': return extension.extend({addNodeView: () => ReactNodeViewRenderer(ExpandView)});
  case 'mediaSingle': return extension.extend<MediaOptions>({
    addOptions: () => ({mediaUrl: setup.mediaUrl}),
    addNodeView: () => ReactNodeViewRenderer(MediaView),
  });
  default: return extension;
  }
}

export function editorExtensions(setup: EditorSetup): AnyExtension[] {
  return [
    ...schemaExtensions(setup).map((extension) => withView(extension, setup)),
    Placeholder.configure({placeholder: setup.placeholder ?? '', includeChildren: false}),
    Suggestions.configure({source: setup.source}),
    Hotkeys.configure({link: setup.link, submit: setup.submit}),
  ];
}
