import {useId, useRef, useState} from 'react';
import {createIssueSchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText, useDelayed} from './api';
import './label-picker.css';

const {element} = createIssueSchema.shape.labels.unwrap().in;
const limit = 30;

export function readLabels(form: FormData, name: string) {
  const values = form.getAll(name).map(String).filter(Boolean);
  const pending = issueFormText(form,name + '.draft').trim();
  return [...new Set(pending ? [...values,pending] : values)];
}

export function LabelPicker({name, label, initial = [], required, escapeClosesEditor}: {
  name: string; label: string; initial?: readonly string[]; required?: boolean; escapeClosesEditor?: boolean;
}) {
  const {t,number} = useText();
  const [labels, setLabels] = useState(initial);
  const [draft, setDraft] = useState('');
  const [open,setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const choices = useRef<HTMLUListElement>(null);
  const choicesId = useId();
  const prefix = draft.trim();
  const delayed = useDelayed(prefix);
  const full = labels.length >= limit;
  const current = open && !full && !!prefix && delayed === prefix;
  const suggestions = useResource<{values:string[]}>(current
    ? '/query/suggestions?' + new URLSearchParams({field:'labels',prefix,limit:'8'}) : null);
  const values = current ? (suggestions.data?.values ?? []).filter(value => !labels.includes(value)) : [];
  function add(value: string) {
    if (!element.safeParse(value).success || full || labels.includes(value)) return;
    setLabels([...labels,value]);
    setDraft('');
    input.current?.focus();
  }
  return (
    <div className="issue-label-picker" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }} onKeyDown={event => {
      if (event.key === 'Escape' && open && (values.length > 0 || !escapeClosesEditor)) {
        event.preventDefault();
        event.stopPropagation();
        input.current?.focus();
        setOpen(false);
      }
    }}>
      <Field label={label} hintText={full ? t('issues.labelLimit',{count:number(limit)}) : t('issues.labelPickerHint')}>
        <input ref={input} name={name + '.draft'} value={draft} maxLength={element.maxLength ?? 64}
          autoComplete="off" disabled={full} required={required && !labels.length}
          onFocus={() => setOpen(true)} onChange={event => {setDraft(event.target.value);setOpen(true);}}
          aria-controls={values.length ? choicesId : undefined}
          onKeyDown={event => {
            if (event.key === 'Enter' && prefix && !event.nativeEvent.isComposing) {
              event.preventDefault();
              add(prefix);
            }
            if (event.key === 'ArrowDown' && values.length) {
              event.preventDefault();
              choices.current?.querySelector('button')?.focus();
            }
          }} />
      </Field>
      {values.length > 0 && <ul ref={choices} id={choicesId} className="issue-label-choices" aria-label={t('issues.labelSuggestions')}>
        {values.map(value => <li key={value}>
          <button type="button" className="btn" onClick={() => add(value)}>{value}</button>
        </li>)}
      </ul>}
      <input type="hidden" name={name} value="" />
      {labels.length > 0 && <div className="issue-label-selected">
        {labels.map(value => <span className="issue-label-chip" key={value}>
          <input type="hidden" name={name} value={value} />
          <span>{value}</span>
          <button className="icon-btn" type="button" aria-label={t('issues.labelRemove',{value})}
            onClick={() => {
              setLabels(labels.filter(label => label !== value));
              requestAnimationFrame(() => input.current?.focus());
            }}><Icon name="close" /></button>
        </span>)}
      </div>}
    </div>
  );
}
