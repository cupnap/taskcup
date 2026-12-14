import { useState } from 'react';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';
import { personLabel } from '../../ui/identity';

export type Candidate = { id: string; name: string; active?: boolean; serviceAccount?: boolean };
export function UserSelect({
  path,
  label,
  name,
  value,
  onChange,
  initial,
  version = 0,
  optional,
  searchLabel,
}: {
  path: string;
  label: string;
  name: string;
  value: string;
  onChange: (id: string) => void;
  initial?: Candidate;
  version?: number;
  optional?: string;
  searchLabel?: string;
}) {
  const { t } = useText();
  const [query, search] = useState('');
  const [selected, setSelected] = useState<Candidate>();
  const result = usePages<Candidate>(
    query ? path + '?' + new URLSearchParams({ q: query }) : path,
    version,
  );
  const current =
    selected?.id === value
      ? selected
      : initial?.id === value
        ? initial
        : undefined;
  const items =
    current && !result.items.some((item) => item.id === value)
      ? [current, ...result.items]
      : result.items;
  // A creator without directory access may still assign themselves as project lead.
  if (
    result.error === 'FORBIDDEN' &&
    current &&
    path === '/projects/candidates'
  ) {
    return (
      <>
        <Input label={label} value={current.name} readOnly />
        <input type="hidden" name={name} value={value} />
      </>
    );
  }
  return (
    <div className="user-select">
      <Input
        label={searchLabel ?? t('projects.searchPeople')}
        type="search"
        value={query}
        maxLength={120}
        onChange={(event) => search(event.target.value)}
      />
      <Field label={label}>
        <select
          name={name}
          value={value}
          required={optional === undefined}
          onChange={(event) => {
            const choice = items.find(
              (person) => person.id === event.target.value,
            );
            setSelected(choice);
            onChange(choice?.id ?? '');
          }}
        >
          <option value="">{optional ?? t('projects.chooseUser')}</option>
          {items.map((person) => (
            <option value={person.id} key={person.id} disabled={person.active === false && person.id !== value}>
              {personLabel(person, t)}
            </option>
          ))}
        </select>
      </Field>
      {query && result.loaded && !result.items.length && (
        <small role="status">{t('projects.noPeople')}</small>
      )}
      {result.hasMore && (
        <button
          type="button"
          className="text-btn"
          onClick={result.more}
          disabled={result.busy}
        >
          {t('projects.moreUsers')}
        </button>
      )}
      <Notice error={result.error} />
    </div>
  );
}
