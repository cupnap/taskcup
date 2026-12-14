import {useState} from 'react';
import type {Issue, IssuePerson} from '@taskcup/shared';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {pointsOf} from '../boards/issue-fields';
import {issueFormText, issuePath, useDelayed} from '../issues/api';
import {IssueDialog, More} from '../issues/common';
import {MentionEditor} from '../issues/MentionEditor';
import {copyIssueText, issueLink} from './api';
import {DialogActions, IssueOperationForm} from './Dialogs';

type Creation = {issue: Issue; close: () => void; created: (issue: Issue) => void};

export function CloneIssueDialog({issue, close, created}: Creation) {
  const {t} = useText();
  const options: {name: string; label: MessageKey}[] = [
    {name:'includeAttachments',label:'issue-ops.cloneAttachments'},
    {name:'includeLinks',label:'issue-ops.cloneLinks'},
    ...(!issue.type.subtask ? [{name:'includeChildren', label:issue.type.epic
      ? 'issue-ops.cloneChildren' as const : 'issue-ops.cloneSubtasks' as const}] : []),
    ...(!issue.type.epic && !issue.type.subtask ? [{name:'includeSprint', label:'issue-ops.cloneSprint' as const}] : []),
    ...(issue.assigneeId ? [{name:'includeAssignee',label:'issue-ops.cloneAssignee' as const}] : []),
    {name:'includeCustomFields',label:'issue-ops.cloneCustomFields'},
    {name:'includeComments',label:'issue-ops.cloneComments'},
  ];
  return <IssueOperationForm title={t('issue-ops.clone')} close={close} save={async data => {
    created(await command<Issue>(issuePath(issue.key) + '/clone','POST',{
      title:issueFormText(data,'title'),
      ...Object.fromEntries(options.map(({name}) => [name,data.has(name)])),
    }));
  }}>
    <Input name="title" required maxLength={255} label={t('issues.field.title')} data-initial-focus
      defaultValue={t('issue-ops.cloneTitleDefault',{title:issue.title}).slice(0,255).replace(/\p{Cs}$/u,'')}/>
    <fieldset className="ops-checklist">
      <legend>{t('issue-ops.cloneOptions')}</legend>
      {options.map(({name,label}) => <label key={name}>
        <input type="checkbox" name={name}/><span>{t(label)}</span>
      </label>)}
    </fieldset>
  </IssueOperationForm>;
}

export function SplitIssueDialog({issue, close, created}: Creation) {
  const {t} = useText();
  const points = pointsOf(issue);
  const sprint = issue.extensions?.sprint;
  const sprintId = typeof sprint === 'string' ? sprint : undefined;
  const placement = !issue.type.epic && !issue.type.subtask;
  return <IssueOperationForm title={t('issue-ops.split')} close={close} save={async data => {
    const points = (key: string) => {
      const value = issueFormText(data,key);
      return value === '' ? undefined : Number(value);
    };
    created(await command<Issue>(issuePath(issue.key) + '/split','POST',{
      title: issueFormText(data,'title'),
      description: issueFormText(data,'description'),
      storyPoints: points('storyPoints'),
      sourceStoryPoints: points('sourceStoryPoints'),
      ...(placement && {sprintId: issueFormText(data,'sprintId') || null}),
    }));
  }}>
    <p className="muted">{t('issue-ops.splitDescription')}</p>
    <Input name="title" required maxLength={255} label={t('issues.field.title')} data-initial-focus/>
    <MentionEditor name="description" label={t('issues.field.description')} rows={3}
      scope={{projectId:issue.projectId, parentId:issue.parentId ?? undefined}}/>
    {placement && <div className="issue-form-grid">
      <Input type="number" min="0" step="any" name="storyPoints" label={t('issue-ops.splitPoints')}/>
      <Input type="number" min="0" step="any" name="sourceStoryPoints" label={t('issue-ops.sourcePoints')} defaultValue={points ?? ''}/>
    </div>}
    {placement && sprintId && <Field label={t('issue-ops.splitSprint')}>
      <select name="sprintId">
        <option value="">{t('issue-ops.backlog')}</option>
        <option value={sprintId}>{t('issue-ops.sameSprint')}</option>
      </select>
    </Field>}
  </IssueOperationForm>;
}

export function ShareIssueDialog({issue, close, allowEmail, sent}: {
  issue: Issue; close: () => void; allowEmail: boolean; sent: () => void;
}) {
  const {t} = useText();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<IssuePerson[]>([]);
  const delayed = useDelayed(query.trim());
  const path = issuePath(issue.key) + '/share';
  const recipients = usePages<IssuePerson>(allowEmail && query.trim() === delayed
    ? path + '/recipients?' + new URLSearchParams({q:delayed}) : null);
  const task = useTask();
  const clipboard = useTask();
  const href = issueLink(issue.key);
  return <IssueDialog title={t('issue-ops.share')} close={() => {if (!task.busy) close();}}>
    <form className="stack ops-form" onSubmit={event => {
      event.preventDefault();
      if (!selected.length) return;
      const message = issueFormText(new FormData(event.currentTarget),'message');
      void task.run(async () => {
        await command(path,'POST',{recipientIds:selected.map(({id}) => id), message});
        sent();
        close();
      });
    }}>
      <div className="ops-share-link">
        <Input dir="ltr" label={t('issue-ops.shareLink')} readOnly value={href} onFocus={event => event.currentTarget.select()} />
        <button className="btn" type="button" onClick={() => void clipboard.run(() => copyIssueText(href),'issue-ops.copiedLink')}>
          <Icon name="copy"/>{t('issue-ops.copyLink')}
        </button>
      </div>
      <Notice error={clipboard.error} success={clipboard.success}/>
      {allowEmail && <>
        <Input type="search" label={t('issue-ops.shareFind')} hint="issue-ops.shareHint" maxLength={254} data-initial-focus
          value={query} onChange={event => setQuery(event.target.value)}/>
        {selected.length > 0 && <ul className="ops-recipients" aria-label={t('issue-ops.recipientSelected')}>
          {selected.map(person => <li key={person.id}><span>{person.name}</span>
            <button type="button" className="icon-btn" aria-label={t('issue-ops.removeRecipient',{name:person.name})}
              onClick={() => setSelected(current => current.filter(({id}) => id !== person.id))}>
              <Icon name="close"/>
            </button>
          </li>)}
        </ul>}
        <Notice error={recipients.error}/>
        {query.trim() === delayed && !recipients.loaded && !recipients.error && <Loading/>}
        {recipients.loaded && !recipients.items.length && <p className="muted">{t('issue-ops.shareEmpty')}</p>}
        {recipients.items.length > 0 && <ul className="issue-picker-results ops-recipient-results">
          {recipients.items.map(person => {
            const added = selected.some(({id}) => id === person.id);
            return <li key={person.id}><button type="button" aria-pressed={added} disabled={!added && selected.length >= 20} onClick={() => setSelected(
              current => added ? current.filter(({id}) => id !== person.id) : [...current,person],
            )}>{person.name}</button></li>;
          })}
        </ul>}
        {recipients.hasMore && <More busy={recipients.busy} more={recipients.more}/>}
        <Field label={t('issue-ops.shareMessage')}><textarea name="message" maxLength={2000} rows={3}/></Field>
        <Notice error={task.error}/>
        <DialogActions label={t('issue-ops.shareSend')} busy={task.busy} disabled={!selected.length} close={close}/>
      </>}
      {!allowEmail && <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" onClick={close}>{t('issues.close')}</button>
      </div>}
    </form>
  </IssueDialog>;
}
