import {useState} from 'react';
import {teamCreateSchema, teamPatchSchema, type TeamPerson, type TeamProfile} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Avatar, Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Dialog} from '../issue-config/controls';
import {issueFormText, useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {peoplePath, searchPath, teamPath, teamsPath} from './paths';

type DialogProps = {close: () => void};
type ProfileDialogProps = DialogProps & {team: TeamProfile; saved: (profile: TeamProfile) => void};

export function TeamEditor({team, mayChangeMembership = true, close, saved}: DialogProps & {
  team?: TeamProfile; mayChangeMembership?: boolean; saved: (profile: TeamProfile) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const title = t(team ? 'teams.edit' : 'teams.create');
  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="stack teams-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const form = new FormData(event.currentTarget);
      const input = {
        name: issueFormText(form, 'name'),
        description: issueFormText(form, 'description'),
        ...(mayChangeMembership ? {membership: issueFormText(form, 'membership')} : {}),
      };
      void task.run(async () => {
        const profile = team
          ? await send<TeamProfile>(teamPath(team.id), 'PATCH', teamPatchSchema, {...input, version: team.version})
          : await send<TeamProfile>(teamsPath, 'POST', teamCreateSchema, input);
        saved(profile);
      });
    }}>
      <Input name="name" label={t('teams.name')} defaultValue={team?.name} required maxLength={120} data-initial-focus />
      <Field label={t('teams.description')}>
        <textarea name="description" rows={4} maxLength={2000} defaultValue={team?.description} />
      </Field>
      {mayChangeMembership && <Field label={t('teams.membership')}>
        <select name="membership" defaultValue={team?.membership ?? 'invite'}>
          <option value="invite">{t('teams.membership.invite')}</option>
          <option value="open">{t('teams.membership.open')}</option>
        </select>
      </Field>}
      <Notice error={task.error} />
      <div className="button-row teams-form-actions">
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy}>{team ? t('issues.save') : title}</button>
      </div>
    </form>
  </Dialog>;
}

export function AddTeamMember({team, close, saved}: ProfileDialogProps) {
  const {t} = useText();
  const [search, change] = useState('');
  const q = useDelayed(search.trim());
  const result = usePages<TeamPerson>(searchPath(peoplePath, q));
  const task = useTask();
  const existing = new Set(team.members.map(({id}) => id));
  const candidates = result.items.filter(person => !existing.has(person.id));
  return <Dialog title={t('teams.addMember')} close={close} busy={task.busy}>
    <div className="stack teams-form">
      <Input type="search" label={t('teams.searchPeople')} value={search} maxLength={254} data-initial-focus
        onChange={event => change(event.currentTarget.value)} />
      {!result.loaded && !result.error && <Loading />}
      {result.loaded && !candidates.length && !result.hasMore && <p className="muted" role="status">{t('teams.pickerMissing')}</p>}
      {candidates.length > 0 && <ul className="teams-choice-list" aria-label={t('teams.people')}>
        {candidates.map(person => <li key={person.id}>
          <button type="button" disabled={task.busy} onClick={() => {
            void task.run(async () => {
              saved(await command<TeamProfile>(teamPath(team.id) + '/members/' + person.id, 'PUT'));
            });
          }}>
            <Avatar name={person.name} />
            <span>{person.name}</span>
          </button>
        </li>)}
      </ul>}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
      <Notice error={result.error ?? task.error} />
    </div>
  </Dialog>;
}

export function ArchiveTeam({team, close, saved}: DialogProps & {team: TeamProfile; saved: () => void}) {
  const {t} = useText();
  const task = useTask();
  return <Dialog title={t('teams.archiveTitle', {name: team.name})} close={close} busy={task.busy}>
    <div className="stack teams-form">
      <p>{t('teams.archiveHint')}</p>
      <Notice error={task.error} />
      <div className="button-row teams-form-actions">
        <button className="btn" type="button" onClick={close} disabled={task.busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button className="btn danger" type="button" disabled={task.busy} onClick={() => {
          void task.run(async () => {
            await command(teamPath(team.id), 'DELETE');
            saved();
          });
        }}>{t('teams.archive')}</button>
      </div>
    </div>
  </Dialog>;
}
