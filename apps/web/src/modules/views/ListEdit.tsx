import {useEffect, useRef, useState, type ReactNode} from 'react';
import {startDateSchema, type Action, type Issue, type IssueOptions, type IssuePatch, type IssueScreens,
  type IssueSummary, type IssueTransition} from '@taskcup/shared';
import {get} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {codeOf, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {personLabel} from '../../ui/identity';
import {useSiteFeature} from '../admin-settings/presentation';
import {issueFormText, issuePath, patchIssue, splitLabels, useIssueMembers} from '../issues/api';
import {More} from '../issues/common';
import {TransitionScreen} from '../issues/extensions';
import {fieldOnScreen} from '../screens/issue-ui';

const editFields = {
  title: {id: 'title', message: 'views-list.editTitle', action: 'issue.edit'},
  status: {id: 'statusId', message: 'issues.field.status', action: 'issue.transition'},
  type: {id: 'typeId', message: 'issues.field.type', action: 'issue.edit'},
  priority: {id: 'priorityId', message: 'issues.field.priority', action: 'issue.edit'},
  assignee: {id: 'assigneeId', message: 'issues.field.assignee', action: 'issue.assign'},
  labels: {id: 'labels', message: 'issues.field.labels', action: 'issue.edit'},
  dueDate: {id: 'dueDate', message: 'issues.field.dueDate', action: 'issue.edit'},
  startDate: {id: 'startDate', message: 'issue-extras.startDate', action: 'issue.edit'},
} as const satisfies Record<string, {id: string; message: MessageKey; action: Action}>;
type EditField = keyof typeof editFields;
export function editableListField(column: string) {
  return Object.hasOwn(editFields, column) ? editFields[column as EditField].action : undefined;
}

export function ListEditableCell({issue, column, allowed, options, value, changed}: {
  issue: IssueSummary; column: string; allowed: boolean; options?: IssueOptions; value: ReactNode; changed: () => void;
}) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const [data, setData] = useState<{issue: Issue; presentation?: IssueScreens}>();
  const [error, setError] = useState<string>();
  const field = Object.hasOwn(editFields, column) ? editFields[column as EditField] : undefined;
  useEffect(() => {
    if (!open || !field) return;
    let active = true;
    const path = issuePath(issue.key);
    void Promise.all([get<Issue>(path, {background:true}),
      column === 'status' ? undefined : get<IssueScreens>(path + '/screens'),
    ]).then(([loaded, presentation]) => {
      if (active) setData({issue: loaded, presentation});
    }, failure => {
      if (active) setError(codeOf(failure));
    });
    return () => {active = false;};
  }, [open, field, issue.key, column]);
  useEffect(() => {
    if (!open && restore.current) {
      restore.current = false;
      trigger.current?.focus();
    }
  }, [open]);
  function close() {
    restore.current = true;
    setOpen(false);
    setData(undefined);
    setError(undefined);
  }
  if (!field || !allowed) return value;
  const editable = data?.issue.actions.includes(field.action) &&
    (column === 'status' || fieldOnScreen(data.presentation?.edit ?? null, field.id)) && !data?.issue.archivedAt;
  return open
    ? data && editable
      ? <ListEditor issue={data.issue} field={column as EditField} options={options} close={close} changed={changed}
          conflict={code => {close(); setError(code);}}
          required={data.presentation?.edit?.required.includes(field.id)} />
      : <div className="list-cell-state" onKeyDown={event => {
        if (event.key === 'Escape') {event.stopPropagation(); close();}
      }}>
        <Notice error={error} />
        {data && !editable && <p role="status">{t('views-list.editUnavailable')}</p>}
        {!data && !error && <Loading />}
        <button className="text-btn" type="button" onClick={close}>{t('issues.cancel')}</button>
      </div>
    : <>
      <div className="list-cell-value">
        {value}
        <button ref={trigger} type="button" className="icon-btn list-edit-trigger"
          aria-label={t('views-list.edit', {key: issue.key, field: t(field.message)})}
          onClick={() => {setError(undefined); setOpen(true);}}>
          <Icon name="edit" />
        </button>
      </div>
      {error && <div className="list-cell-state"><Notice error={error} /></div>}
    </>;
}

function ListEditor({issue, field, options, required, close, changed, conflict}: {
  issue: Issue; field: EditField; options?: IssueOptions; required?: boolean; close: () => void; changed: () => void;
  conflict: (code: string) => void;
}) {
  const {t} = useText();
  const label = t(editFields[field].message);
  const task = useTask();
  const form = useRef<HTMLFormElement>(null);
  const members = useIssueMembers(field === 'assignee' ? issue.projectId : undefined);
  const transitions = useResource<IssueTransition[]>(field === 'status' ? issuePath(issue.key) + '/transitions' : null);
  const [transition, selectTransition] = useState<IssueTransition>();
  const unassigned = useSiteFeature('unassigned');
  const subtasks = useSiteFeature('subtasks');
  const fetching = field === 'status' && !transitions.data && !transitions.error;
  useEffect(() => {
    if (!fetching) form.current?.querySelector<HTMLElement>('input:not([type="hidden"]),select,button')?.focus();
  }, [fetching]);
  const start = startDateSchema.safeParse(issue.extensions?.startDate).data;
  const people = members.items.map(member => ({id: member.userId, name: personLabel(member,t)}));
  if (issue.assignee && !people.some(({id}) => id === issue.assigneeId)) people.unshift(issue.assignee);
  const statusOptions = transitions.data?.filter(status => status.id !== issue.statusId) ?? [];
  const select = (choices: {id: string; name: string}[], value: string) => <Field label={label}>
    <select name="value" defaultValue={value} required={field === 'status' || required}>
      {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
    </select>
  </Field>;
  async function save(patch: IssuePatch) {
    try {
      await patchIssue(issue.key, {...patch, expected: {projectId: issue.projectId, version: issue.version}});
    } catch (error) {
      const code = codeOf(error);
      if (code !== 'ISSUE_EDIT_STALE' && code !== 'ISSUE_MOVE_STALE') throw error;
      changed();
      conflict(code);
      return;
    }
    changed();
    close();
  }
  const edit = {
    title: <Input name="value" label={label} maxLength={255} required defaultValue={issue.title} />,
    status: statusOptions.length ? select([{id:'', name: t('views-list.chooseStatus')}, ...statusOptions], '') :
      <small>{fetching ? t('workspace.loading') : t('issues.noTransitions')}</small>,
    type: select((options?.types ?? [issue.type]).filter(type => !type.subtask || subtasks || type.id === issue.typeId), issue.typeId),
    priority: select(options?.priorities ?? [issue.priority], issue.priorityId),
    assignee: select([...((unassigned && !required || !issue.assigneeId)
      ? [{id:'', name:t('issues.unassigned')}] : []), ...people], issue.assigneeId ?? ''),
    labels: <Input name="value" label={label} hint="issues.labelsHint" defaultValue={issue.labels.join(', ')} required={required} />,
    dueDate: <DateInput name="value" label={label} defaultValue={issue.dueDate ?? ''} required={required} />,
    startDate: <DateInput name="value" label={label} defaultValue={start ?? ''} required={required} />,
  }[field];
  return <>
    <form ref={form} className="list-cell-editor" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const value = issueFormText(new FormData(event.currentTarget), 'value');
      if (field === 'status') {
        const status = statusOptions.find(option => option.id === value);
        if (!status) return;
        if (status.screen && TransitionScreen) {
          selectTransition(status);
          return;
        }
      }
      const patch: IssuePatch = {
        title: {title: value},
        status: {statusId: value},
        type: {typeId: value},
        priority: {priorityId: value},
        assignee: {assigneeId: value || null},
        labels: {labels: splitLabels(value)},
        dueDate: {dueDate: value || null},
        startDate: {extensions: {startDate: value || null}},
      }[field];
      void task.run(() => save(patch));
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !transition && !task.busy && !event.currentTarget.querySelector('dialog[open]')) {
        event.stopPropagation();
        close();
      }
    }}>
      {edit}
      {field === 'assignee' && members.hasMore && <More busy={members.busy} more={members.more} />}
      <Notice error={task.error ?? transitions.error ?? members.error} />
      <div className="list-cell-actions">
        <button type="submit" className="btn primary" disabled={task.busy || field === 'status' && !statusOptions.length}>
          {t('issues.save')}
        </button>
        <button type="button" className="text-btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
      </div>
    </form>
    {transition?.screen && TransitionScreen && <TransitionScreen issue={issue} status={transition} screen={transition.screen}
      save={save} close={() => {selectTransition(undefined); form.current?.querySelector('select')?.focus();}} />}
  </>;
}
