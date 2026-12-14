import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { useId, useRef, useState } from 'react';
import { documentPalette, safeHref, statusColors, type StatusColor } from '@taskcup/shared';
import { useText, type MessageKey } from '../../../i18n';
import { DateInput } from '../../DateInput';
import { todayTimestamp } from '../commands';
import { PopoverForm } from './form';

export type PopoverProps = {editor: Editor; close: () => void};

function selectedNode(editor: Editor, type: string) {
  const selection = editor.state.selection;
  return selection instanceof NodeSelection && selection.node.type.name === type ? selection.node : undefined;
}

export function normalizeHref(raw: string) {
  const value = raw.trim();
  if (!value) return null;
  if (/^[\w.+-]+@[\w-]+\.[\w.-]+$/.test(value)) return safeHref('mailto:' + value);
  if (!/^[a-z][a-z\d+.-]*:|^[/#]/i.test(value) && /^[^\s/]+\.[^\s/]{2,}/.test(value)) return safeHref('https://' + value);
  return safeHref(value);
}

export function LinkPopover({editor, close}: PopoverProps) {
  const {t} = useText();
  const id = useId();
  const active = editor.isActive('link');
  const [initial] = useState(() => {
    if (active) editor.chain().extendMarkRange('link').run();
    const {from, to} = editor.state.selection;
    return {href: String(editor.getAttributes('link').href ?? ''), text: editor.state.doc.textBetween(from, to, ' ')};
  });
  const [href, setHref] = useState(initial.href);
  const [text, setText] = useState(initial.text);
  const [error, setError] = useState(false);
  function submit() {
    const safe = normalizeHref(href);
    if (!safe) {
      setError(true);
      return;
    }
    const label = text.trim() || safe;
    const {from, to} = editor.state.selection;
    const chain = editor.chain().focus();
    if (label !== initial.text || from === to)
      chain.insertContentAt({from, to}, {type: 'text', text: label, marks: [{type: 'link', attrs: {href: safe}}]});
    else chain.setLink({href: safe});
    chain.run();
    close();
  }
  return (
    <PopoverForm submit={submit}>
      <label htmlFor={id + 'href'}>{t('issues.editor.linkUrl')}</label>
      <input id={id + 'href'} value={href} autoFocus maxLength={2048} inputMode="url" aria-invalid={error || undefined}
        aria-describedby={error ? id + 'error' : undefined} onChange={(event) => {setHref(event.target.value); setError(false);}} />
      <label htmlFor={id + 'text'}>{t('issues.editor.linkText')}</label>
      <input id={id + 'text'} value={text} maxLength={500} onChange={(event) => setText(event.target.value)} />
      {error && <p id={id + 'error'} className="rt-form-error" role="alert">{t('issues.editor.linkInvalid')}</p>}
      <div className="rt-form-actions">
        {active && <button type="button" className="btn" onClick={() => {editor.chain().focus().extendMarkRange('link').unsetLink().run(); close();}}>
          {t('issues.editor.linkRemove')}
        </button>}
        <button type="button" className="btn primary" onClick={submit}>{t('issues.editor.linkApply')}</button>
      </div>
    </PopoverForm>
  );
}

const statusKey = (color: StatusColor) => ('issues.editor.status.' + color) as MessageKey;

export function StatusPopover({editor, close}: PopoverProps) {
  const {t} = useText();
  const id = useId();
  const node = selectedNode(editor, 'status');
  const [text, setText] = useState(node ? String(node.attrs.text) : '');
  const [color, setColor] = useState<StatusColor>(node ? node.attrs.color as StatusColor : 'neutral');
  function apply(nextText = text, nextColor = color) {
    const value = nextText.replace(/\s+/g, ' ').trim().slice(0, 64) || t('issues.editor.statusDefault');
    const palette = node && node.attrs.color === nextColor ? node.attrs.palette as typeof documentPalette | null : documentPalette;
    const attrs = {text: value, color: nextColor, palette};
    if (node) editor.chain().focus().updateAttributes('status', attrs).setTextSelection(editor.state.selection.to).run();
    else editor.chain().focus().insertContent([{type: 'status', attrs}, {type: 'text', text: ' '}]).run();
  }
  return (
    <PopoverForm submit={() => {apply(); close();}}>
      <label htmlFor={id}>{t('issues.editor.statusText')}</label>
      <input id={id} value={text} autoFocus maxLength={64} onChange={(event) => setText(event.target.value)} />
      <fieldset className="rt-status-colors">
        <legend>{t('issues.editor.statusColor')}</legend>
        {statusColors.map((value) => (
          <label key={value} className="rt-status-choice">
            <input type="radio" name={id + 'color'} checked={color === value} onChange={() => setColor(value)} />
            <span className="rt-status" data-color={value} data-palette={documentPalette}>{t(statusKey(value))}</span>
          </label>
        ))}
      </fieldset>
      <div className="rt-form-actions">
        {node && <button type="button" className="btn" onClick={() => {editor.chain().focus().deleteSelection().run(); close();}}>
          {t('issues.editor.statusRemove')}
        </button>}
        <button type="button" className="btn primary" onClick={() => {apply(); close();}}>{t('issues.editor.statusApply')}</button>
      </div>
    </PopoverForm>
  );
}

const isoOf = (timestamp: string) => {
  const date = new Date(Number(timestamp));
  return Number.isNaN(+date) ? '' : date.toISOString().slice(0, 10);
};

export function DatePopover({editor, close}: PopoverProps) {
  const {t} = useText();
  const control = useRef<HTMLDivElement>(null);
  const node = selectedNode(editor, 'date');
  const [value, setValue] = useState(isoOf(node ? String(node.attrs.timestamp) : todayTimestamp()));
  function apply() {
    if (!control.current?.querySelector('input')?.reportValidity()) return;
    const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value + 'T00:00:00Z') : NaN;
    if (Number.isNaN(time)) return;
    const attrs = {timestamp: String(time)};
    if (node) editor.chain().focus().updateAttributes('date', attrs).setTextSelection(editor.state.selection.to).run();
    else editor.chain().focus().insertContent([{type: 'date', attrs}, {type: 'text', text: ' '}]).run();
    close();
  }
  return (
    <PopoverForm submit={apply}>
      <div ref={control}>
        <DateInput label={t('issues.editor.dateValue')} value={value} onValueChange={setValue}
          autoFocus min="0001-01-01" max="9999-12-31" required />
      </div>
      <div className="rt-form-actions">
        {node && <button type="button" className="btn" onClick={() => {editor.chain().focus().deleteSelection().run(); close();}}>
          {t('issues.editor.dateRemove')}
        </button>}
        <button type="button" className="btn primary" onClick={apply}>{t('issues.editor.dateApply')}</button>
      </div>
    </PopoverForm>
  );
}
