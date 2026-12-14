import {useState, type ReactNode} from 'react';
import {Link, NavLink, useNavigate} from 'react-router-dom';
import type {TeamPerson, TeamSummary} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Avatar, EmptyState, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {TeamEditor} from './TeamDialogs';
import {peoplePath, searchPath, teamPath, teamsPath} from './paths';

export function TeamMark() {
  return <span className="teams-mark"><Icon name="users" /></span>;
}

export function TeamDirectory({people = false}: {people?: boolean}) {
  const {user} = useSession();
  const {t} = useText();
  const [creating, create] = useState(false);
  const navigate = useNavigate();
  if (!user?.actions?.includes('teams.view')) return <Notice error="FORBIDDEN" />;
  return <section className="teams-screen">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="teams.directory" /></HeaderContextSlot>
    <Title title={t('teams.directory')}>
      {!people && user.actions.includes('teams.change') && <button type="button" className="btn primary" onClick={() => create(true)}>
        <Icon name="plus" />{t('teams.create')}
      </button>}
    </Title>
    <nav className="tabs teams-tabs" aria-label={t('teams.tabs')}>
      <NavLink end to={teamsPath}>{t('teams.teams')}</NavLink>
      <NavLink to={peoplePath}>{t('teams.people')}</NavLink>
    </nav>
    {people
      ? <DirectoryList<TeamPerson> key="people" people path={peoplePath} render={person =>
        <div className="person"><Avatar name={person.name} /><strong>{person.name}</strong></div>} />
      : <DirectoryList<TeamSummary> key="teams" path={teamsPath} render={team =>
        <div className="teams-record">
          <TeamMark />
          <div>
            <Link to={teamPath(team.id)}>{team.name}</Link>
            {team.description && <p className="muted">{team.description}</p>}
          </div>
          <span className="teams-membership muted">{t(`teams.membership.${team.membership}`)}</span>
        </div>} />}
    {creating && <TeamEditor close={() => create(false)} saved={team => {
      create(false);
      void navigate(teamPath(team.id));
    }} />}
  </section>;
}

function DirectoryList<T extends {id: string}>({people = false, path, render}: {
  people?: boolean; path: string; render: (item: T) => ReactNode;
}) {
  const {t} = useText();
  const [search, change] = useState('');
  const [version, revise] = useState(0);
  const q = useDelayed(search.trim());
  const result = usePages<T>(searchPath(path, q), version);
  return <div className="teams-directory">
    <div className="teams-search">
      <Input type="search" label={t(people ? 'teams.searchPeople' : 'teams.searchTeams')} value={search} maxLength={254}
        onChange={event => change(event.currentTarget.value)} />
    </div>
    <Notice error={result.error} />
    {result.error && <button className="text-btn" type="button" onClick={() => revise(version + 1)}>{t('workspace.retry')}</button>}
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <EmptyState
      icon={q ? 'search' : people ? 'profile' : 'users'}
      title={t(q ? 'teams.noResults' : people ? 'teams.emptyPeople' : 'teams.emptyTeams')}
      hint={t(q ? 'teams.noResultsHint' : people ? 'teams.emptyPeopleHint' : 'teams.emptyTeamsHint')} />}
    {result.items.length > 0 && <ul className="teams-records">
      {result.items.map(item => <li key={item.id}>{render(item)}</li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </div>;
}
