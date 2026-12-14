import {useState} from 'react';
import {Link} from 'react-router-dom';
import type {BoardLocation, Project, QuerySavedFilter} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {filterLink} from '../query/Filters';
import {boardPath} from './api';

type Choice = {id: string; name: string; active?: boolean; serviceAccount?: boolean};

export function BoardFilterField({value, change, required = false, missing = false}: {
  value: string; change: (id: string) => void; required?: boolean; missing?: boolean;
}) {
  const {t} = useText();
  const filters = usePages<QuerySavedFilter>('/query/filters');
  const fallback = useResource<QuerySavedFilter>(value && !missing && !filters.items.some(({id}) => id === value)
    ? '/query/filters/' + encodeURIComponent(value) : null);
  const selected = filters.items.find(({id}) => id === value) ?? fallback.data;
  return (
    <div className="board-field-picker">
      <Field label={t('boards.composition.filter')} hint="boards.composition.filterHint">
        <select value={value} required={required} onChange={(event) => change(event.target.value)}>
          <option value="">{t(required ? 'boards.composition.chooseFilter' : 'boards.composition.projectIssues')}</option>
          {value && !filters.items.some(({id}) => id === value) && <option value={value}>
            {selected?.name ?? t(missing ? 'boards.composition.missingFilter' : 'boards.composition.currentFilter')}
          </option>}
          {filters.items.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>
      {missing && <small className="muted" role="status">{t('boards.composition.replaceFilterHelp')}</small>}
      {selected && <div className="board-filter-access">
        <span>{t('boards.composition.filterAccess', {access: t(selected.share.kind === 'all' ? 'query.allUsers' : `query.${selected.share.kind}`)})}</span>
        <Link to={filterLink(selected.id)}>{t('boards.composition.openFilter')}</Link>
      </div>}
      {filters.loaded && !filters.items.length && !selected && (
        <Link to="/search">{t('boards.composition.makeFilter')}</Link>
      )}
      <Notice error={filters.error} />
      {filters.hasMore && <More busy={filters.busy} more={filters.more} />}
    </div>
  );
}

export function BoardLocationField({value, change, ownId, projectId}: {
  value?: BoardLocation; change: (location: BoardLocation) => void; ownId: string; projectId: string;
}) {
  const {t} = useText();
  const projects = usePages<Project>(value?.kind === 'project' ? '/projects' : null);
  const current = useResource<Project>(value?.kind === 'project' && !projects.items.some(({id}) => id === value.id)
    ? '/projects/' + encodeURIComponent(value.id) : null);
  return (
    <div className="board-field-picker">
      <Field label={t('boards.composition.location')} hint="boards.composition.locationHint">
        <select value={value?.kind ?? ''} onChange={(event) => change(event.target.value === 'user'
          ? {kind:'user', id:ownId} : {kind:'project', id:projectId})}>
          {!value && <option value="" disabled>{t('boards.composition.unknownLocation')}</option>}
          <option value="project">{t('projects.project')}</option>
          <option value="user">{t('boards.composition.personal')}</option>
        </select>
      </Field>
      {value?.kind === 'project' && <>
        <Field label={t('boards.composition.locationProject')}>
          <select value={value.id} required onChange={(event) => change({kind:'project', id:event.target.value})}>
            <option value="" disabled>{t('boards.composition.chooseProject')}</option>
            {value.id && !projects.items.some(({id}) => id === value.id) && <option value={value.id}>
              {current.data?.name ?? t('boards.composition.currentProject')}
            </option>}
            {projects.items.map(({id, name, key, archived}) => <option key={id} value={id} disabled={archived && value.id !== id}>
              {t('boards.composition.projectOption', {name,key})}
            </option>)}
          </select>
        </Field>
        <Notice error={projects.error} />
        {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
      </>}
    </div>
  );
}

export function BoardAdministratorsField({boardId, kind, value, change, initial}: {
  boardId: string; kind: 'user' | 'group'; value: string[]; change: (ids: string[]) => void; initial?: Choice[];
}) {
  const {t} = useText();
  const [search, setSearch] = useState('');
  const [choice, setChoice] = useState('');
  const [known, setKnown] = useState(() => new Map(initial?.map(item => [item.id, item])));
  const delayed = useDelayed(search.trim());
  const params = new URLSearchParams({kind});
  if (delayed) params.set('q', delayed);
  const choices = usePages<Choice>(boardPath(boardId) + '/administrator-candidates?' + params);
  const candidates = choices.items.filter(({id, active}) => !value.includes(id) && active !== false);
  const label = (id: string) => {
    const item = known.get(id) ?? choices.items.find(candidate => candidate.id === id);
    if (item) return kind === 'user' ? personLabel(item, t) : item.name;
    return t(kind === 'user' ? 'boards.composition.unknownUser' : 'boards.composition.unknownGroup', {id:id.slice(-4)});
  };
  return (
    <div className="board-field-picker">
      <ul className="board-administrator-list">
        {value.map(id => <li key={id}>
          <span>{label(id)}</span>
          <button className="text-btn" type="button" onClick={() => change(value.filter(item => item !== id))}
            aria-label={t('boards.composition.removeAdministrator', {name:label(id)})}>{t('boards.composition.remove')}</button>
        </li>)}
      </ul>
      <Input label={t(kind === 'user' ? 'boards.composition.searchUsers' : 'boards.composition.searchGroups')}
        type="search" value={search} maxLength={120} onChange={(event) => {setSearch(event.target.value); setChoice('');}} />
      <div className="board-administrator-add">
        <Field label={t(kind === 'user' ? 'boards.composition.user' : 'boards.composition.group')}>
          <select value={choice} onChange={(event) => setChoice(event.target.value)} disabled={!candidates.length}>
            <option value="">{t('boards.composition.chooseAdministrator')}</option>
            {candidates.map(item => <option key={item.id} value={item.id}>{kind === 'user' ? personLabel(item, t) : item.name}</option>)}
          </select>
        </Field>
        <button className="btn" type="button" disabled={!choice || value.length >= 100} onClick={() => {
          const selected = candidates.find(({id}) => id === choice);
          if (!selected) return;
          setKnown(new Map(known).set(selected.id, selected));
          change([...value, selected.id]);
          setChoice('');
        }}>{t('boards.composition.add')}</button>
      </div>
      {!choices.loaded && !choices.error && <Loading />}
      {delayed && choices.loaded && !choices.items.length && <small role="status">{t('boards.composition.candidatesEmpty')}</small>}
      <Notice error={choices.error} />
      {choices.hasMore && <More busy={choices.busy} more={choices.more} />}
    </div>
  );
}
