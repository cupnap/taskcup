import {useEffect, useId, useRef, useState} from 'react';
import type {TeamOption} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Input, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {searchPath, teamsPath} from './paths';

export function IssueTeamPicker({initial, labelled = true}: {initial?: TeamOption | null; labelled?: boolean}) {
  const {t} = useText();
  const [selected, setSelected] = useState(initial);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const input = search.trim();
  const q = useDelayed(input);
  const result = usePages<TeamOption>(open && input === q ? searchPath(teamsPath, q) : null);
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const picker = useId();
  useEffect(() => {
    if (open) popup.current?.querySelector('input')?.focus();
  }, [open]);
  function close() {
    setOpen(false);
    setSearch('');
    trigger.current?.focus();
  }
  function select(team: TeamOption | null) {
    setSelected(team);
    close();
  }
  return <fieldset className="teams-issue-picker" onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <legend className={labelled ? undefined : 'sr-only'}>{t('teams.field')}</legend>
    <div className="teams-picker-actions">
      <button type="button" className="btn teams-picker-trigger" ref={trigger} aria-label={t('teams.pickTeam')}
        aria-expanded={open} aria-controls={open ? picker : undefined} onClick={() => {
          if (open) close();
          else setOpen(true);
        }}>
        <span>{selected?.archived ? t('teams.archived') : selected?.name ?? t('teams.pickTeam')}</span>
        <Icon name="down" />
      </button>
      {selected && <button type="button" className="icon-btn" aria-label={t('teams.clearTeam')}
        title={t('teams.clearTeam')} onClick={() => select(null)}>
        <Icon name="close" />
      </button>}
    </div>
    {open && <div ref={popup} className="teams-picker-content" id={picker}>
      <Input type="search" value={search} label={t('teams.searchTeams')} maxLength={254}
        onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}}
        onChange={event => setSearch(event.currentTarget.value)} />
      {!result.loaded && !result.error && <Loading />}
      {result.loaded && !result.items.length && <p role="status" className="muted">{t(q ? 'teams.pickerMissing' : 'teams.pickerEmpty')}</p>}
      {result.items.length > 0 && <ul className="teams-choice-list" aria-label={t('teams.teams')}>
        {result.items.map(team => <li key={team.id}>
          <button type="button" aria-pressed={team.id === selected?.id} onClick={() => select(team)}>
            {team.name}
          </button>
        </li>)}
      </ul>}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
      <Notice error={result.error} />
    </div>}
    <input type="hidden" name="team" value={selected?.id ?? ''} />
  </fieldset>;
}

export function readTeamSelection(form: FormData) {
  const value = form.get('team');
  return typeof value === 'string' && value ? value : null;
}
