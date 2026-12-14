import type {Editor} from '@tiptap/core';
import {Fragment} from '@tiptap/pm/model';
import {Selection, TextSelection, type EditorState} from '@tiptap/pm/state';
import type {RichDocument} from '@taskcup/shared';
import {documentToEditor, type EditorNames} from './convert';

function insertion(state: EditorState, blocks: Fragment) {
  const {$head, $from} = state.selection;
  const cursor = state.selection instanceof TextSelection ? $head : $from;
  const {depth, parent, parentOffset} = cursor;
  const offset = cursor.pos;
  const index = cursor.index();
  if (!parent.isTextblock) return parent.canReplace(index, index, blocks)
    ? {from: offset, to: offset, content: blocks}
    : undefined;

  const textblock = blocks.childCount === 1 && blocks.firstChild?.type.name === 'paragraph' ? blocks.firstChild : undefined;
  if (textblock && !parent.type.spec.code && parentOffset > 0 && parentOffset < parent.content.size)
    return {from: offset, to: offset, content: textblock.content};

  const container = cursor.node(depth - 1);
  const blockIndex = cursor.index(depth - 1);
  const from = cursor.before();
  const to = cursor.after();
  if (parent.content.size || parent.type.name !== 'paragraph') {
    if (parentOffset === 0 && container.canReplace(blockIndex, blockIndex, blocks)) return {from, to: from, content: blocks};
    if (parentOffset === parent.content.size && container.canReplace(blockIndex + 1, blockIndex + 1, blocks))
      return {from: to, to, content: blocks};
  }

  // The cursor can split a paragraph within a block container. The schema
  // check prevents ProseMirror's fitting heuristic from dropping fragment nodes.
  const left = parentOffset > 0 ? Fragment.from(parent.cut(0, parentOffset)) : Fragment.empty;
  const right = parentOffset < parent.content.size ? Fragment.from(parent.cut(parentOffset)) : Fragment.empty;
  const content = left.append(blocks).append(right);
  return (!parent.type.spec.code && (left.size || right.size || parent.type.name === 'paragraph') &&
    container.canReplace(blockIndex, blockIndex + 1, content)) ? {from, to, content} : undefined;
}

export function markupTransaction(state: EditorState, document: RichDocument, names?: EditorNames) {
  if (!document.content.length) return undefined;
  const blocks = state.schema.nodeFromJSON(documentToEditor(document, names)).content;
  const change = insertion(state, blocks);
  if (!change) return undefined;
  const tr = state.tr.replaceWith(change.from, change.to, change.content);
  if (!tr.docChanged) return undefined;
  const end = tr.mapping.map(change.to);
  tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
  return tr.scrollIntoView();
}

export function insertMarkup(editor: Editor, document: RichDocument, names?: EditorNames) {
  const tr = markupTransaction(editor.state, document, names);
  if (!tr) return false;
  editor.view.dispatch(tr);
  return true;
}
