import {useState, type ReactNode} from 'react';
import type {BulkCollectionMode, BulkEditCollections, IssuePerson} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueComponentPicker} from '../components/IssuePicker';
import {issueFormText, issuePath, useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {LabelPicker, readLabels} from '../issues/LabelPicker';
import {VersionPicker} from '../releases/VersionPicker';

const collectionLabels = {
  labels:'issues.field.labels',
  components:'components.field',
  fixVersions:'releases.fixVersions',
  affectedVersions:'releases.affectedVersions',
  watchers:'issues.watchers',
} as const satisfies Record<keyof BulkEditCollections, MessageKey>;

type CollectionField = keyof typeof collectionLabels;
const fields = Object.keys(collectionLabels) as CollectionField[];
export const isCollectionField = (name: string): name is CollectionField => Object.hasOwn(collectionLabels,name);
const modes = {
  add:'bulk.add',
  replace:'bulk.replace',
  remove:'bulk.remove',
  clear:'bulk.clearValues',
} as const satisfies Record<BulkCollectionMode, MessageKey>;

const modeName = (field: CollectionField) => 'bulk.collection.' + field;

export function readBulkCollections(form: HTMLFormElement, data: FormData, {t,number}: ReturnType<typeof useText>) {
  const collections: BulkEditCollections = {};
  const lines: {label:string;value:string}[] = [];
  for (const field of fields) {
    const mode = issueFormText(data,modeName(field));
    if (!Object.hasOwn(modes,mode)) continue;
    const label = t(collectionLabels[field]);
    const action = t(modes[mode as BulkCollectionMode]);
    if (mode === 'clear') {
      collections[field] = {mode};
      lines.push({label,value:action});
      continue;
    }
    const values = field === 'labels' ? readLabels(data,'bulk.labels') : data.getAll(field).map(String);
    if (!values.length) {
      const select = form.elements.namedItem(modeName(field));
      if (select instanceof HTMLSelectElement) select.focus();
      return {missing:label} as const;
    }
    collections[field] = {mode:mode as Exclude<BulkCollectionMode,'clear'>,values};
    const names = field === 'labels' ? values :
      Array.from(form.querySelectorAll<HTMLInputElement>(`input[name="${field}"][data-option-label]`),
        input => input.dataset.optionLabel ?? '').filter(Boolean);
    const remaining = values.length - Math.min(names.length,5);
    const preview = names.slice(0,5);
    if (remaining > 0) preview.push(t('bulk.selectedSample',{count:number(remaining)}));
    lines.push({label,value:action + ' · ' + preview.join(', ')});
  }
  return {collections,lines} as const;
}

export function CollectionControl({field, projectId, issueKey}: {field: CollectionField; projectId: string; issueKey: string}) {
  const {t} = useText();
  const [mode,setMode] = useState<BulkCollectionMode>('add');
  const label = t(collectionLabels[field]);
  const includeArchivedVersions = mode === 'remove' && (field === 'fixVersions' || field === 'affectedVersions');
  return <div className="bulk-collection">
    <select name={modeName(field)} aria-label={t('bulk.collectionMode',{field:label})} value={mode}
      onChange={event => setMode(event.target.value as BulkCollectionMode)}>
      {(Object.keys(modes) as BulkCollectionMode[]).map(value => <option key={value} value={value}>{t(modes[value])}</option>)}
    </select>
    {field === 'components' && (mode === 'clear' || mode === 'replace') &&
      <small className="muted">{t('bulk.archivedComponents')}</small>}
    {mode !== 'clear' && <CollectionValues key={String(includeArchivedVersions)}
      field={field} label={label} projectId={projectId} issueKey={issueKey} includeArchivedVersions={includeArchivedVersions} />}
  </div>;
}

function CollectionValues({field,label,projectId,issueKey,includeArchivedVersions}: {
  field: CollectionField; label:string; projectId:string; issueKey:string;includeArchivedVersions:boolean;
}) {
  const [selected,setSelected] = useState<string[]>([]);
  switch (field) {
    case 'labels':
      return <LabelPicker name="bulk.labels" label={label} />;
    case 'components':
      return <IssueComponentPicker projectId={projectId} initiallyOpen />;
    case 'watchers':
      return <WatcherPicker issueKey={issueKey} />;
    default:
      return <VersionPicker projectId={projectId} label={label} name={field} value={selected}
        onChange={setSelected} multiple hideLabel includeArchived={includeArchivedVersions} />;
  }
}

function WatcherPicker({issueKey}: {issueKey:string}) {
  const {t} = useText();
  const [search,setSearch] = useState('');
  const [selected,setSelected] = useState<IssuePerson[]>([]);
  const q = useDelayed(search.trim());
  const people = usePages<IssuePerson>(issuePath(issueKey) + '/mentions?' + new URLSearchParams({q}), 0, {pageSize: 15});
  const ids = new Set(selected.map(person => person.id));
  const remove = (id:string) => setSelected(current => current.filter(person => person.id !== id));
  let choices: ReactNode;
  if (people.error) choices = <Notice error={people.error} />;
  else if (!people.loaded) choices = <Loading />;
  else if (!people.items.length) choices = <p className="muted">{t('issue-extras.noWatcherCandidates')}</p>;
  else choices = <div className="bulk-watcher-options">
    {people.items.map(person => <label key={person.id}>
      <input type="checkbox" checked={ids.has(person.id)} disabled={selected.length >= 100 && !ids.has(person.id)}
        onChange={event => {
          if (event.currentTarget.checked) setSelected(current => [...current,person]);
          else remove(person.id);
        }} />
      <span>{person.name}</span>
    </label>)}
  </div>;
  return <div className="bulk-watcher-picker">
    <Input type="search" label={t('issue-extras.findWatcher')} maxLength={120} value={search}
      onChange={event => setSearch(event.target.value)}
      onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}} />
    {selected.length > 0 && <div className="issue-label-selected">{selected.map(person =>
      <span className="issue-label-chip" key={person.id}>
        <span>{person.name}</span>
        <input type="hidden" name="watchers" value={person.id} data-option-label={person.name} />
        <button type="button" className="icon-btn" onClick={() => remove(person.id)}
          aria-label={t('bulk.unselectValue',{name:person.name})}><Icon name="close" /></button>
      </span>)}
    </div>}
    {choices}
    {people.hasMore && <More busy={people.busy} more={people.more} />}
  </div>;
}
