import type {KeyboardEvent} from 'react';
import {documentLimits} from '@taskcup/shared';
import {Field} from '../components';

export function PlainTextField({label, labelledBy, rows, value, onChange, autoFocus, placeholder, required, invalid, onSubmit, onEscape}: {
  label: string;
  labelledBy?: string;
  rows: number;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  placeholder?: string;
  required?: boolean;
  invalid?: boolean;
  onSubmit?: () => void;
  onEscape?: () => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && onEscape) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && onSubmit) {
      event.preventDefault();
      onSubmit();
    }
  }
  const area = <textarea aria-labelledby={labelledBy} value={value} rows={rows} maxLength={documentLimits.maxText}
    placeholder={placeholder} autoFocus={autoFocus} required={required} aria-invalid={invalid || undefined}
    onKeyDown={onKeyDown} onChange={(event) => onChange(event.target.value)} />;
  return labelledBy ? <div className="field">{area}</div> : <Field label={label}>{area}</Field>;
}
