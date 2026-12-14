import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Page, ReleaseVersionOption } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Loading, Notice } from '../../ui/components';
import { usePages, useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';

export type VersionChoice = ReleaseVersionOption;
export const projectReleasesPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId) + '/releases';
export const projectVersionsPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId) + '/versions';

export function useVersionOptions(projectId: string, selected: readonly string[]) {
  const path = projectVersionsPath(projectId) + '/options';
  const result = useResource<Page<VersionChoice>>(selected.length ? path + '?' + new URLSearchParams({
    ids: [...selected].sort().join(','), limit: '100',
  }) : null);
  useProjectEvents(selected.length ? projectId : undefined, event => {
    if (event.type === 'releases.changed') result.refresh();
  }, result.refresh);
  return result;
}

export function VersionLinks({projectId, ids}: {projectId: string; ids: readonly string[]}) {
  const {t} = useText();
  const result = useVersionOptions(projectId, ids);
  if (!ids.length) return <span className="muted">{t('issues.none')}</span>;
  if (!result.data && !result.error) return <Loading />;
  return (
    <div className="release-selected">
      {result.data?.items.map(version => (
        <Link key={version.id} className="release-pill" to={projectReleasesPath(projectId) + '/' + version.id}>
          {version.name}
        </Link>
      ))}
      {!result.error && !result.data?.items.length && <span className="muted">{t('issues.none')}</span>}
      <Notice error={result.error} />
    </div>
  );
}

type PickerProps = {
  projectId: string;
  label: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  multiple?: boolean;
  name?: string;
  autoFocus?: boolean;
  hideLabel?: boolean;
  disabled?: boolean;
  status?: VersionChoice['status'];
  exclude?: string;
  includeArchived?: boolean;
};

export function VersionPicker({
  projectId, label, value, onChange, multiple = false, name, autoFocus, hideLabel, disabled, status, exclude, includeArchived,
}: PickerProps) {
  const {t, number} = useText();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [chosen, setChosen] = useState<VersionChoice[]>([]);
  const optionsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const path = projectVersionsPath(projectId) + '/options';
  const params = new URLSearchParams(query ? {q: query} : {});
  const result = usePages<VersionChoice>(open ? path + (params.size ? '?' + params : '') : null, revision);
  const archived = usePages<VersionChoice>(open && includeArchived ? path + '?' + new URLSearchParams({status:'archived',q:query}) : null, revision);
  const selected = useVersionOptions(projectId, value);
  const available = [...result.items,...archived.items];
  const known = new Map([...chosen, ...available, ...(selected.data?.items ?? [])].map(row => [row.id, row]));
  const choices = available.filter(row => row.id !== exclude && (!status || row.status === status));
  const pending = !result.loaded || includeArchived && !archived.loaded;
  const error = result.error ?? archived.error;
  const more = result.hasMore ? result : archived;
  const reset = () => setRevision(n => n + 1);
  useProjectEvents(open ? projectId : undefined, event => {
    if (event.type === 'releases.changed') reset();
  }, reset);
  useEffect(() => {
    if (open) search.current?.focus();
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  function toggle(option: VersionChoice) {
    setChosen(current => [...current.filter(({id}) => id !== option.id), option]);
    const next = value.includes(option.id) ? value.filter(id => id !== option.id)
      : multiple ? [...value, option.id] : [option.id];
    onChange(next);
    if (!multiple) close();
  }
  return (
    <div className="release-picker" onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
      <button ref={trigger} autoFocus={autoFocus} data-initial-focus={autoFocus ? '' : undefined} className="btn release-picker-trigger" type="button"
        aria-label={label} aria-controls={optionsId} aria-expanded={open} disabled={disabled}
        onClick={() => setOpen(!open)}>
        {!hideLabel && <span>{label}</span>}
        <span className="muted">
          {value.length > 0 ? t('releases.selectedCount', {count: number(value.length)}) : t('releases.selectVersion')}
        </span>
        <Icon name="down" />
      </button>
      {value.length > 0 && (
        <div className="release-selected">
          {value.map(id => {
            const title = known.get(id)?.name ?? t('releases.selectedUnknown');
            return (
              <span className="release-pill" key={id}>
                <span>{title}</span>
                <button className="icon-btn" type="button" disabled={disabled}
                  aria-label={t('releases.removeVersion', {name: title})}
                  onClick={() => {
                    onChange(value.filter(valueId => id !== valueId));
                    trigger.current?.focus();
                  }}><Icon name="close" /></button>
              </span>
            );
          })}
        </div>
      )}
      {name && value.map(id => <input key={id} type="hidden" name={name} value={id} data-option-label={known.get(id)?.name} />)}
      <div id={optionsId} hidden={!open}>
        {open && (
          <div className="release-picker-options">
            <input type="search" aria-label={t('releases.search')} placeholder={t('releases.search')} maxLength={120}
              ref={search} onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}} value={query} onChange={event => setQuery(event.target.value)} disabled={disabled} />
            <Notice error={error} />
            {pending && !error && <Loading />}
            {!pending && !choices.length && <p className="muted">{t('releases.noOptions')}</p>}
            <ul>
              {choices.map(version => (
                <li key={version.id}>
                  {multiple ? (
                    <label className="release-choice">
                      <input type="checkbox" checked={value.includes(version.id)} disabled={disabled || value.length >= 100 && !value.includes(version.id)}
                        onChange={() => toggle(version)} />
                      <span>{version.name}</span>
                      <small className="muted">{t(`releases.${version.status}`)}</small>
                    </label>
                  ) : (
                    <button className="release-choice" type="button" aria-pressed={value.includes(version.id)}
                      disabled={disabled} onClick={() => toggle(version)}>
                      <span>{version.name}</span>
                      <small className="muted">{t(`releases.${version.status}`)}</small>
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {more.hasMore && (
              <button className="text-btn" type="button" disabled={more.busy} onClick={more.more}>{t('workspace.more')}</button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
