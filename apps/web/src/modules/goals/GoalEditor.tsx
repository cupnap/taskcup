import {useState} from 'react';
import {goalCreateSchema, goalPatchSchema, type Goal, type Project} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {Dialog} from '../issue-config/controls';
import {issueFormText, useIssueMembers} from '../issues/api';
import {More} from '../issues/common';
import {goalPath, goalsPath} from './paths';

export type GoalDraft = {goal?: Goal; parentId?: string};

export function GoalEditor({project, draft, close, saved}: {
  project: Project; draft: GoalDraft; close: () => void; saved: (goal: Goal) => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const task = useTask();
  const {goal, parentId} = draft;
  const [owner, setOwner] = useState(goal?.ownerId ?? user?.id ?? '');
  const [parent, setParent] = useState(goal?.parentId ?? parentId ?? '');
  const [parentSearch, setParentSearch] = useState('');
  const endpoint = goalsPath(project.id);
  const choices = usePages<Goal>(parentId ? null : endpoint + '?' + new URLSearchParams({q: parentSearch.trim()}));
  const existingParent = useResource<Goal>(goal?.parentId ? goalPath(project.id, goal.parentId) : null);
  const members = useIssueMembers(project.actions.includes('project.members.view') ? project.id : undefined);
  const available = members.items.filter(member => member.active !== false || member.userId === goal?.ownerId);
  const title = t(goal ? 'goals.edit' : parentId ? 'goals.createSubgoal' : 'goals.create');

  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="goals-form" onSubmit={event => {
      event.preventDefault();
      event.stopPropagation();
      if (task.busy) return;
      const data = new FormData(event.currentTarget);
      const input = {
        name: issueFormText(data, 'name'),
        description: issueFormText(data, 'description'),
        targetDate: issueFormText(data, 'targetDate') || null,
        parentId: parent || null,
        ownerId: owner || undefined,
      };
      void task.run(async () => {
        const result = goal
          ? await send<Goal>(goalPath(project.id, goal.id), 'PATCH', goalPatchSchema, {...input, version: goal.version})
          : await send<Goal>(endpoint, 'POST', goalCreateSchema, input);
        saved(result);
      });
    }}>
      <Input name="name" label={t('goals.name')} defaultValue={goal?.name} maxLength={120} required data-initial-focus />
      <Field label={t('goals.description')}>
        <textarea name="description" defaultValue={goal?.description} rows={3} maxLength={10000} />
      </Field>
      <DateInput name="targetDate" label={t('goals.targetDate')} defaultValue={goal?.targetDate ?? ''} />
      <div>
        <Field label={t('goals.owner')}>
          <select value={owner} onChange={event => setOwner(event.currentTarget.value)} required>
            {user && !available.some(member => member.userId === user.id) &&
              <option value={user.id}>{user.name}</option>}
            {goal && goal.ownerId !== user?.id && !available.some(member => member.userId === goal.ownerId) &&
              <option value={goal.ownerId}>{goal.ownerName ?? t('goals.ownerCurrent')}</option>}
            {available.map(member => <option key={member.userId} value={member.userId}>{personLabel(member, t)}</option>)}
          </select>
        </Field>
        {members.hasMore && <More busy={members.busy} more={members.more} />}
        <Notice error={members.error} />
      </div>
      {!parentId && <div className="goals-form">
        <Input type="search" label={t('goals.search')} value={parentSearch} maxLength={120}
          onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}}
          onChange={event => setParentSearch(event.currentTarget.value)} />
        <Field label={t('goals.parent')}>
          <select value={parent} onChange={event => setParent(event.currentTarget.value)}>
            <option value="">{t('goals.noParent')}</option>
            {parent && !choices.items.some(candidate => candidate.id === parent) &&
              <option value={parent}>{existingParent.data?.id === parent ? existingParent.data.name : t('goals.parent')}</option>}
            {choices.items.filter(candidate => candidate.id !== goal?.id).map(candidate =>
              <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
          </select>
        </Field>
        {choices.hasMore && <More busy={choices.busy} more={choices.more} />}
        <Notice error={choices.error} />
      </div>}
      <Notice error={task.error} />
      <div className="goals-controls">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{goal ? t('issues.save') : title}</button>
      </div>
    </form>
  </Dialog>;
}
