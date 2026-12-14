import {useRef, useState} from 'react';
import {Link, useNavigate, useParams} from 'react-router-dom';
import {idSchema, type TeamPerson, type TeamProfile} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Avatar, Badge, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {TeamMark} from './Directory';
import {AddTeamMember, ArchiveTeam, TeamEditor} from './TeamDialogs';
import {teamPath, teamsPath} from './paths';

export function TeamProfilePage() {
  const {teamId} = useParams();
  const {user} = useSession();
  const valid = idSchema.safeParse(teamId);
  const allowed = user?.actions?.includes('teams.view');
  const result = useResource<TeamProfile>(valid.success && allowed ? teamPath(valid.data) : null);
  if (!allowed) return <Notice error="FORBIDDEN" />;
  if (!valid.success) return <Notice error="NOT_FOUND" />;
  if (!result.data) return result.error ? <Notice error={result.error} /> : <Loading />;
  return <ProfileContents key={result.data.id} initial={result.data} />;
}

function ProfileContents({initial}: {initial: TeamProfile}) {
  const {user} = useSession();
  const {t} = useText();
  const navigate = useNavigate();
  const [team, setTeam] = useState(initial);
  const [revision, revise] = useState(0);
  const [dialog, setDialog] = useState<'edit' | 'archive' | 'add'>();
  const addButton = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const task = useTask();
  const path = teamPath(team.id);
  const query = '/search?' + new URLSearchParams({q: 'team = "' + team.id + '"'});
  const members = usePages<TeamPerson>(team.nextMemberCursor ? path + '/members' : null, revision);
  const rows = members.loaded ? members.items : team.members;
  const mayChangeMembership = team.isMember || !!user?.actions?.includes('teams.admin');
  const canJoin = !team.isMember && team.membership === 'open' && team.canManage;

  function saved(profile: TeamProfile) {
    setDialog(undefined);
    setTeam(profile);
    revise(current => current + 1);
  }

  function membership(personId: string, method: 'PUT' | 'DELETE') {
    void task.run(async () => {
      const profile = await command<TeamProfile>(path + '/members/' + personId, method);
      saved(profile);
      requestAnimationFrame(() => (addButton.current ?? title.current)?.focus());
    });
  }

  return <section className="teams-screen">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="teams.profile" /></HeaderContextSlot>
    <Link className="teams-back" to={teamsPath}>{t('teams.allTeams')}</Link>
    <div className="teams-profile-heading">
      <TeamMark />
      <h1 ref={title} tabIndex={-1}>{team.name}</h1>
      {team.canManage && <button className="btn" type="button" onClick={() => setDialog('edit')}>{t('teams.edit')}</button>}
    </div>
    <Notice error={task.error} />
    <div className="teams-profile-columns">
      <section className="panel teams-members">
        <header className="teams-panel-heading">
          <h2>{t('teams.members')}</h2>
          {team.canManage && <button className="btn primary" type="button" ref={addButton} onClick={() => setDialog('add')}>
            <Icon name="plus" />{t('teams.addMember')}
          </button>}
        </header>
        <Notice error={members.error} />
        {rows.length === 0 && <p className="muted">{t('teams.noMembers')}</p>}
        {rows.length > 0 && <ul className="teams-records">
          {rows.map(person => <li key={person.id} className="teams-member-row">
            <div className="person"><Avatar name={person.name} /><strong>{person.name}</strong></div>
            {team.canManage && person.id !== user?.id && <button className="icon-btn teams-remove" type="button"
              aria-label={t('teams.removeMember', {name: person.name})} disabled={task.busy}
              onClick={() => membership(person.id, 'DELETE')}>
              <Icon name="close" />
            </button>}
          </li>)}
        </ul>}
        {members.hasMore && <More busy={members.busy} more={members.more} />}
      </section>
      <section className="panel teams-about">
        <h2>{t('teams.description')}</h2>
        <p className={team.description ? 'teams-description' : 'muted'}>{team.description || t('teams.noDescription')}</p>
        <div className="teams-membership-line">
          <strong>{t('teams.membership')}</strong>
          <Badge text={t(`teams.membership.${team.membership}`)} variant={team.membership === 'open' ? 'live' : ''} />
        </div>
        <Link to={query}>{t('teams.teamIssues')}</Link>
        <div className="teams-profile-actions">
          {(canJoin || team.isMember) && user && <button className="btn" type="button" disabled={task.busy}
            onClick={() => membership(user.id, team.isMember ? 'DELETE' : 'PUT')}>
            {t(team.isMember ? 'teams.leave' : 'teams.join')}
          </button>}
          {team.canManage && <button className="text-btn danger" type="button" onClick={() => setDialog('archive')}>
            {t('teams.archive')}
          </button>}
        </div>
      </section>
    </div>
    {dialog === 'edit' && <TeamEditor team={team} mayChangeMembership={mayChangeMembership} close={() => setDialog(undefined)} saved={saved} />}
    {dialog === 'add' && <AddTeamMember team={team} close={() => setDialog(undefined)} saved={saved} />}
    {dialog === 'archive' && <ArchiveTeam team={team} close={() => setDialog(undefined)} saved={() => {void navigate(teamsPath);}} />}
  </section>;
}
