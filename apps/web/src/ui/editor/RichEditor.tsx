import type { Editor, Range } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ChecklistTemplate, RichDocument } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { FilePickerInput } from '../FilePicker';
import { filterItems, insertItems, type CommandContext, type InsertItem, type PopoverKind } from './commands';
import { documentReader, documentToEditor } from './convert';
import { findEmoji, type EmojiEntry } from './emoji';
import { editorExtensions } from './extensions';
import { anchorOf, Floating, type Anchor } from './floating';
import { pasteHandlers, uploadFiles, type UploadedFile, type UploadNotice } from './paste';
import { DatePopover, LinkPopover, StatusPopover } from './popovers/inline';
import { EmojiPicker, TemplatePicker, WikiDialog } from './popovers/pickers';
import { optionId, SuggestionList, type MentionPerson } from './SuggestionList';
import { closeSuggestion, consumedKeys, type SuggestKind, type SuggestSource, type SuggestState } from './suggest';
import { ContextBar } from './toolbar/ContextBar';
import { EditorToolbar } from './toolbar/Toolbar';
import './editor.css';

export type RichEditorProps = {
  label: string;
  value: RichDocument;
  onChange: (document: RichDocument) => void;
  placeholder?: string;
  mentionName?: (id: string) => string | undefined;
  mediaName?: (id: string) => string | undefined;
  mediaUrl?: (id: string) => string | undefined;
  searchPeople?: (query: string, signal: AbortSignal) => Promise<MentionPerson[]>;
  upload?: (file: File) => Promise<UploadedFile>;
  uploadHint?: MessageKey;
  templates?: ChecklistTemplate[];
  autoFocus?: boolean;
  onSubmit?: () => void;
  onEscape?: () => void;
  describedBy?: string;
  required?: boolean;
  invalid?: boolean;
};

type Popover = {kind: PopoverKind; anchor: Anchor};
const popoverLabels: Record<PopoverKind, MessageKey> = {
  link: 'issues.editor.block.link', status: 'issues.editor.block.status', date: 'issues.editor.block.date',
  emoji: 'issues.editor.block.emoji', templates: 'issues.editor.templatesTitle', wiki: 'issues.editor.wikiTitle',
};

function selectionAnchor(editor: Editor): Anchor {
  const {from} = editor.state.selection;
  try {
    return anchorOf(editor.view.coordsAtPos(from));
  } catch {
    return anchorOf(editor.view.dom.getBoundingClientRect());
  }
}

function chooseSuggestion(kind: SuggestKind, item: unknown, range: Range, editor: Editor, context: CommandContext) {
  if (kind === 'slash') {
    editor.chain().focus().deleteRange(range).run();
    (item as InsertItem).run(context);
  } else if (kind === 'mention') {
    const person = item as MentionPerson;
    editor.chain().focus().insertContentAt(range, [{type: 'mention', attrs: {id: person.id, kind: person.kind ?? null, label: person.name}}, {type: 'text', text: ' '}]).run();
  } else {
    const emoji = item as EmojiEntry;
    editor.chain().focus().insertContentAt(range, [{type: 'emoji', attrs: {shortName: emoji.shortName, text: emoji.text}}, {type: 'text', text: ' '}]).run();
  }
}

export function RichEditor(props: RichEditorProps) {
  const {t, dateOnly, errorText} = useText();
  const listId = useId();
  const latest = useRef(props);
  useEffect(() => {latest.current = props;});
  const suggestRef = useRef<SuggestState>(undefined);
  const [suggest, setSuggest] = useState<SuggestState>();
  const [popover, setPopover] = useState<Popover>();
  const [dismissed, setDismissed] = useState<number>();
  const [notice, setNotice] = useState<UploadNotice>();
  const files = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const readDocument = useRef<ReturnType<typeof documentReader>>(undefined);

  const context = useMemo<CommandContext>(() => ({
    get editor() {return editorRef.current!;},
    open: (kind) => {
      const editor = editorRef.current;
      if (editor) setPopover({kind, anchor: selectionAnchor(editor)});
    },
    pickFiles: () => {
      if (latest.current.upload) files.current?.click();
      else setNotice({kind: 'blocked'});
    },
  }), []);

  const source = useMemo<SuggestSource>(() => ({
    items: (kind, query, signal) => {
      if (kind === 'emoji') return findEmoji(query, 8);
      if (kind === 'mention') return latest.current.searchPeople?.(query, signal) ?? [];
      return filterItems(insertItems.filter((item) => (item.id !== 'mention' || latest.current.searchPeople) &&
        (item.id !== 'template' || latest.current.templates)), query);
    },
    choose: (kind, item, range, editor) => chooseSuggestion(kind, item, range, editor, context),
    show: (state) => {
      suggestRef.current = state;
      setSuggest(state);
    },
    current: () => suggestRef.current,
  }), [context]);

  const editor = useEditor({
    extensions: editorExtensions({
      placeholder: props.placeholder ?? t('issues.editor.placeholder'),
      formatDate: (timestamp) => dateOnly(new Date(Number(timestamp))),
      checkboxLabel: (_checked, text) => t('issues.editor.checklistItem', {text: text || t('issues.editor.checklistEmpty')}),
      mediaUrl: (id) => latest.current.mediaUrl?.(id),
      source,
      link: () => context.open('link'),
      submit: () => latest.current.onSubmit?.(),
    }),
    content: documentToEditor(props.value, {mentionName: props.mentionName, mediaName: props.mediaName}),
    autofocus: props.autoFocus ? 'end' : false,
    immediatelyRender: typeof document !== 'undefined',
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: {
        role: 'textbox', 'aria-multiline': 'true', 'aria-label': props.label, class: 'rt-content',
        ...(props.describedBy ? {'aria-describedby': props.describedBy} : {}),
      },
      ...pasteHandlers({
        editor: () => editorRef.current,
        get upload() {return latest.current.upload;},
        notify: setNotice,
        names: {mentionName: (id) => latest.current.mentionName?.(id)},
      }),
    },
    onUpdate: ({editor: current}) => {
      latest.current.onChange(readDocument.current!(current.state.doc));
    },
  }, []);
  if (editor && editorRef.current !== editor)
    readDocument.current = documentReader(editor.state.doc, props.value);
  editorRef.current = editor;

  const inline = useEditorState({editor, selector: ({editor: current}) => {
    if (!current) return undefined;
    const selection = current.state.selection;
    const type = selection instanceof NodeSelection ? selection.node.type.name : undefined;
    return type === 'status' || type === 'date' ? {kind: type as PopoverKind, at: selection.from} : undefined;
  }});

  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const attributes: Record<string, string | undefined> = suggest?.rect && suggest.items.length
      ? {'aria-controls': listId, 'aria-autocomplete': 'list', 'aria-activedescendant': optionId(listId, suggest.index)}
      : {'aria-controls': undefined, 'aria-autocomplete': undefined, 'aria-activedescendant': undefined};
    for (const [name, value] of Object.entries(attributes))
      if (value === undefined) dom.removeAttribute(name);
      else dom.setAttribute(name, value);
  }, [editor, suggest, listId]);
  useEffect(() => {
    if (!editor) return;
    const element = editor.view.dom;
    if (props.required) element.setAttribute('aria-required', 'true');
    else element.removeAttribute('aria-required');
    if (props.invalid) element.setAttribute('aria-invalid', 'true');
    else element.removeAttribute('aria-invalid');
  }, [editor, props.required, props.invalid]);

  if (!editor)
    return (
      <div className="rt-editor">
        <div className="rt-surface"><div className="rt-content" role="textbox" aria-multiline="true" aria-label={props.label}
          aria-required={props.required || undefined} aria-invalid={props.invalid || undefined} /></div>
      </div>
    );
  const implied = !popover && inline && dismissed !== inline.at ? {kind: inline.kind, anchor: selectionAnchor(editor)} : undefined;
  const shown = popover ?? implied;
  const closePopover = () => {
    if (inline) setDismissed(inline.at);
    setPopover(undefined);
    editor.commands.focus();
  };

  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || consumedKeys.has(event.nativeEvent) || suggest) return;
    if (shown) {
      event.stopPropagation();
      closePopover();
      return;
    }
    if (!latest.current.onEscape) return;
    event.preventDefault();
    event.stopPropagation();
    latest.current.onEscape();
  }

  const popoverProps = {editor, close: closePopover};
  return (
    <div className="rt-editor" onKeyDown={keydown}>
      <EditorToolbar editor={editor} context={context} />
      <ContextBar editor={editor} context={context} />
      <EditorContent editor={editor} className="rt-surface" />
      {suggest && (
        <SuggestionList state={suggest} listId={listId}
          choose={(item) => source.choose(suggest.kind, item, suggest.range, editor)}
          hover={(index) => source.show({...suggest, index})}
          close={() => {
            closeSuggestion(editor, suggest.kind);
            editor.commands.focus();
          }} />
      )}
      {shown && (
        <Floating anchor={shown.anchor} close={closePopover} label={t(popoverLabels[shown.kind])} className={'rt-pop rt-pop-' + shown.kind}>
          {shown.kind === 'link' && <LinkPopover {...popoverProps} />}
          {shown.kind === 'status' && <StatusPopover {...popoverProps} />}
          {shown.kind === 'date' && <DatePopover {...popoverProps} />}
          {shown.kind === 'emoji' && <EmojiPicker {...popoverProps} />}
          {shown.kind === 'templates' && <TemplatePicker {...popoverProps} templates={props.templates ?? []} />}
          {shown.kind === 'wiki' && <WikiDialog {...popoverProps} />}
        </Floating>
      )}
      <FilePickerInput inputRef={files} multiple onFiles={picked => {
        if (picked.length && latest.current.upload) void uploadFiles(editor, picked, latest.current.upload, setNotice);
      }} />
      {notice?.kind === 'uploading' && <p className="rt-notice" role="status">{t('issues.editor.uploading', {name: notice.name})}</p>}
      {notice?.kind === 'failed' && (
        <p className="notice error" role="alert">
          {t('issues.editor.uploadFailed', {name: notice.name})} {notice.code ? errorText(notice.code) : null}
        </p>
      )}
      {notice?.kind === 'blocked' && <p className="rt-notice" role="status">{t(props.uploadHint ?? 'issues.editor.uploadUnavailable')}</p>}
    </div>
  );
}
