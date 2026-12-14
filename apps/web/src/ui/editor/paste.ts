import type { Editor } from '@tiptap/core';
import type { EditorView } from '@tiptap/pm/view';
import { looksLikeWiki, wikiToDocument, type RichDocument } from '@taskcup/shared';
import { documentToEditor, type EditorNames } from './convert';

export type UploadedFile = {id: string; name: string; contentType: string; preview: boolean};
export type UploadNotice = {kind: 'uploading' | 'failed'; name: string; code?: string} | {kind: 'blocked'};

export function pastedDocument(text: string, html: string): RichDocument | undefined {
  if (html.trim() || !text.trim() || !looksLikeWiki(text)) return undefined;
  return wikiToDocument(text);
}

export function insertDocument(editor: Editor, document: RichDocument, names?: EditorNames) {
  const content = documentToEditor(document, names).content ?? [];
  return editor.chain().focus().insertContent(content).run();
}

const imageTypes = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const embedsAsImage = (file: UploadedFile) => file.preview && imageTypes.has(file.contentType.split(';', 1)[0]!.trim().toLowerCase());

export function insertUploaded(editor: Editor, file: UploadedFile, at?: number) {
  const chain = editor.chain().focus();
  if (at !== undefined) chain.setTextSelection(at);
  const content = embedsAsImage(file)
    ? {type: 'mediaSingle', attrs: {id: file.id, name: file.name, alt: file.name, layout: 'center'}}
    : [{type: 'mediaInline', attrs: {id: file.id, name: file.name}}, {type: 'text', text: ' '}];
  return chain.insertContent(content).run();
}

export async function uploadFiles(editor: Editor, files: File[], upload: (file: File) => Promise<UploadedFile>,
  notify: (notice: UploadNotice | undefined) => void, at?: number) {
  let position = at;
  for (const file of files) {
    notify({kind: 'uploading', name: file.name});
    try {
      const uploaded = await upload(file);
      if (editor.isDestroyed) return;
      insertUploaded(editor, uploaded, position);
      position = undefined;
      notify(undefined);
    } catch (error) {
      notify({kind: 'failed', name: file.name, code: error instanceof Error ? error.message : undefined});
      return;
    }
  }
}

export type PasteSetup = {
  editor: () => Editor | null;
  upload?: (file: File) => Promise<UploadedFile>;
  notify: (notice: UploadNotice | undefined) => void;
  names?: EditorNames;
};

const filesOf = (data: DataTransfer | null) => Array.from(data?.files ?? []);

export function pasteHandlers(setup: PasteSetup) {
  return {
    handlePaste(view: EditorView, event: ClipboardEvent) {
      const editor = setup.editor();
      if (!editor) return false;
      const files = filesOf(event.clipboardData);
      if (files.length) {
        if (!setup.upload) setup.notify({kind: 'blocked'});
        else void uploadFiles(editor, files, setup.upload, setup.notify);
        return true;
      }
      if (view.state.selection.$from.parent.type.spec.code) return false;
      const document = pastedDocument(event.clipboardData?.getData('text/plain') ?? '', event.clipboardData?.getData('text/html') ?? '');
      if (!document) return false;
      insertDocument(editor, document, setup.names);
      return true;
    },
    handleDrop(view: EditorView, event: DragEvent, _slice: unknown, moved: boolean) {
      const editor = setup.editor();
      const files = filesOf(event.dataTransfer);
      if (moved || !editor || !files.length) return false;
      event.preventDefault();
      if (!setup.upload) {
        setup.notify({kind: 'blocked'});
        return true;
      }
      const at = view.posAtCoords({left: event.clientX, top: event.clientY})?.pos;
      void uploadFiles(editor, files, setup.upload, setup.notify, at);
      return true;
    },
  };
}
