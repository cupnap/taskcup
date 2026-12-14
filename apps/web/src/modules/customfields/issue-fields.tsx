import { Fragment, useEffect, useRef, useState } from 'react';
import { isVersionCustomField, type CustomFieldDefinition, type Issue, type Screen } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { patchIssue } from '../issues/api';
import type { IssueFieldExtension } from '../issues/Fields';
import { More } from '../issues/common';
import { fieldOnScreen } from '../screens/issue-ui';
import { customValues, editableField, PageControls, projectFields, readFields, ReferencePages, usePeople, useReferenceDirectories, usesPeople, ValueDisplay, ValueInput, withStoredGroupNames, type Person, type References } from './values';

function CardField({issue,field,people,references,refresh,editable}: {
  issue: Issue; field: CustomFieldDefinition; people: Person[]; references: References; refresh: () => void; editable: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  const [editing,setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  const canEdit = editableField(field) && editable && issue.actions.includes('issue.edit');
  useEffect(() => {
    if (editing && !editor.current?.querySelector('[contenteditable="true"]')) editor.current?.querySelector<HTMLElement>('input:not([type=hidden]):not(:disabled), select, textarea, button')?.focus();
  }, [editing]);
  const value = customValues(issue.extensions)[field.id];
  function close() {
    setEditing(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  return <div className="issue-detail-row cf-detail" data-editing={editing && canEdit || undefined}><dt hidden={editing && canEdit && isVersionCustomField(field.kind)} title={editableField(field) ? field.description || field.helpText : undefined}>
    {field.name}
    {!editableField(field) && field.description && <small className="cf-readonly-description">{field.description}</small>}
  </dt><dd>
    {editing && canEdit ? <form ref={editor} className="issue-editor" onSubmit={(event) => {
      event.preventDefault();
      const fields = readFields(new FormData(event.currentTarget));
      void task.run(async () => {
        await patchIssue(issue.key, {extensions:{customFields:fields}});
        close(); refresh();
      });
    }} onKeyDown={(e) => {if (e.key === 'Escape') {e.stopPropagation();close();}}}>
      <ValueInput field={field} value={value} people={people} references={references} projectId={issue.projectId} autoFocus/>
      <Notice error={task.error}/>
      <div className="issue-actions">
        <button type="submit" className="btn primary" disabled={task.busy}>{t('issues.save')}</button>
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
      </div>
    </form> : <div className="issue-inline-value">
      <div><ValueDisplay renderer={field.renderer} options={field.options} kind={field.kind} value={value} people={people}
        references={references} projectId={issue.projectId} pluginType={field.pluginType}/></div>
      {canEdit && <button ref={trigger} type="button" className="issue-edit-trigger"
        aria-label={t('issues.editField',{field:field.name})} onClick={() => setEditing(true)}>{t('issues.edit')}</button>}
    </div>}
  </dd></div>;
}
export function useCustomCardFields(issue: Issue, refresh: () => void, view: Screen | null, edit: Screen | null, enabled: boolean) {
  const {t} = useText();
  const result = usePages<CustomFieldDefinition>(enabled ? projectFields(issue.projectId) + '?typeId=' + issue.typeId : null);
  const definitions = result.items.filter(field => fieldOnScreen(view, field.id));
  const kinds = definitions.map(field => field.kind);
  const users = usePeople(issue.projectId,kinds.some(usesPeople));
  const dirs = useReferenceDirectories(issue.projectId,kinds,issue.actions.includes('permissions.manage'));
  const references = withStoredGroupNames(dirs.references,issue.extensions);
  const values = customValues(issue.extensions);
  const fields = definitions.map(field => ({
    id: field.id, label: field.name, value: values[field.id],
    node: <CardField issue={issue} refresh={refresh} field={field} people={users.items} references={references}
      editable={fieldOnScreen(edit, field.id)}/>,
  }));
  const support = (result.error || users.error || result.hasMore || users.hasMore || dirs.projects.error ||
    dirs.groups.error || dirs.projects.hasMore || dirs.groups.hasMore) ? <div className="issue-detail-row"><dt>{t('customfields.fields')}</dt><dd>
      <Notice error={result.error}/><PageControls result={users}/><ReferencePages result={dirs}/>
      {result.hasMore && <More busy={result.busy} more={result.more}/>}
    </dd></div> : null;
  return {fields, support};
}

function CustomCardFields({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const {fields, support} = useCustomCardFields(issue, refresh, null, null, true);
  return <>{fields.map(({id, node}) => <Fragment key={id}>{node}</Fragment>)}{support}</>;
}
export default [{id: 'customFields', Component: CustomCardFields}] satisfies IssueFieldExtension[];
