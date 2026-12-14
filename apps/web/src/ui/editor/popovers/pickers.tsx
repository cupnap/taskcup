import {useEffect, useId, useMemo, useRef, useState} from 'react';
import type { Editor } from '@tiptap/core';
import { documentLimits, mentionKey, parseMarkup, type ChecklistTemplate } from '@taskcup/shared';
import { useText } from '../../../i18n';
import type {EditorNames} from '../convert';
import { findEmoji, type EmojiEntry } from '../emoji';
import { newLocalId } from '../ids';
import {insertMarkup} from '../markup-insertion';
import { PopoverForm } from './form';
import type { PopoverProps } from './inline';

export function insertEmoji(props: PopoverProps, entry: EmojiEntry) {
  props.editor.chain().focus().insertContent({type: 'emoji', attrs: {shortName: entry.shortName, text: entry.text}}).run();
}

export function EmojiPicker(props: PopoverProps) {
  const {t} = useText();
  const id = useId();
  const [query, setQuery] = useState('');
  const found = findEmoji(query, 96);
  return (
    <div className="rt-emoji-picker">
      <input type="search" value={query} autoFocus aria-label={t('issues.editor.emojiSearch')} placeholder={t('issues.editor.emojiSearch')}
        aria-controls={id} onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && found[0]) {
            event.preventDefault();
            insertEmoji(props, found[0]);
            props.close();
          }
        }} />
      <div id={id} className="rt-emoji-grid" role="group" aria-label={t('issues.editor.emojiList')}>
        {found.map((entry) => (
          <button key={entry.shortName} type="button" title={entry.shortName} aria-label={entry.shortName}
            onClick={() => {insertEmoji(props, entry); props.close();}}>{entry.text}</button>
        ))}
      </div>
      {!found.length && <p className="rt-empty" role="status">{t('issues.editor.emojiEmpty')}</p>}
    </div>
  );
}

export function insertTemplate(props: PopoverProps, template: ChecklistTemplate) {
  props.editor.chain().focus().insertContent({type: 'taskList', content: template.items.map((text) => ({
    type: 'taskItem', attrs: {localId: newLocalId(), checked: false},
    content: [{type: 'paragraph', content: text.trim() ? [{type: 'text', text: text.trim()}] : []}],
  }))}).run();
}

export function TemplatePicker({templates, ...props}: PopoverProps & {templates: ChecklistTemplate[]}) {
  const {t} = useText();
  if (!templates.length) return <p className="rt-empty" role="status">{t('issues.editor.templatesEmpty')}</p>;
  return (
    <ul className="rt-template-list" aria-label={t('issues.editor.templatesTitle')}>
      {templates.map((template) => (
        <li key={template.id}>
          <button type="button" autoFocus={template === templates[0]} onClick={() => {insertTemplate(props, template); props.close();}}>
            <span>{template.name}</span><small>{t('issues.editor.templateItems', {count: template.items.length})}</small>
          </button>
        </li>
      ))}
    </ul>
  );
}

function editorNames(editor: Editor): EditorNames {
  const mentions = new Map<string, string>();
  const media = new Map<string, string>();
  editor.state.doc.descendants((node) => {
    const {id, kind, label, name} = node.attrs as {id?: string; kind?: 'team' | null; label?: string; name?: string};
    if (!id) return;
    if (node.type.name === 'mention' && label) mentions.set(mentionKey({id, kind: kind ?? undefined}), label);
    if ((node.type.name === 'mediaSingle' || node.type.name === 'mediaInline') && name) media.set(id, name);
  });
  return {mentionName: (id) => mentions.get(id), mediaName: (id) => media.get(id)};
}


export function WikiDialog(props: PopoverProps) {
  const {t} = useText();
  const id = useId();
  const [text, setText] = useState('');
  const [blocked, setBlocked] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // Focus after the floating panel is positioned and visible.
    const frame = requestAnimationFrame(() => input.current?.focus({preventScroll: true}));
    return () => cancelAnimationFrame(frame);
  }, []);
  const parsed = useMemo(() => parseMarkup(text), [text]);
  const ready = parsed.ok && parsed.document.content.length > 0;
  const problem = !parsed.ok ? t('issues.editor.markupInvalid') : blocked ? t('issues.editor.markupBlocked') : undefined;
  function apply() {
    if (!ready) return;
    if (insertMarkup(props.editor, parsed.document, editorNames(props.editor))) props.close();
    else setBlocked(true);
  }
  return (
    <PopoverForm className="rt-wiki" submit={apply}>
      <label htmlFor={id}>{t('issues.editor.wikiLabel')}</label>
      <textarea ref={input} id={id} value={text} rows={6} maxLength={documentLimits.maxText}
        aria-invalid={Boolean(problem) || undefined} aria-describedby={id + 'hint' + (problem ? ' ' + id + 'problem' : '')}
        onChange={(event) => {setText(event.target.value); setBlocked(false);}} />
      <p id={id + 'hint'} className="rt-hint">{t('issues.editor.wikiHint')}</p>
      {problem && <p id={id + 'problem'} className="rt-limit" role="alert">{problem}</p>}
      <div className="rt-form-actions">
        <button type="button" className="btn" onClick={props.close}>{t('issues.editor.cancel')}</button>
        <button type="button" className="btn primary" disabled={!ready} onClick={apply}>{t('issues.editor.wikiApply')}</button>
      </div>
    </PopoverForm>
  );
}
