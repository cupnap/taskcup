import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { issueVersionIdsSchema, type Issue } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';
import type { IssueFieldExtension } from '../issues/Fields';
import { patchIssue } from '../issues/api';
import { issueVersionFields } from './issue-extensions';
import { VersionLinks, VersionPicker } from './VersionPicker';

type Field = typeof issueVersionFields[number];

function readVersions(issue: Pick<Issue, 'extensions'>, field: Field) {
  const result = issueVersionIdsSchema.safeParse(issue.extensions?.[field]);
  return result.success ? result.data : [];
}

function EditVersions({issue, field, refresh}: {issue: Issue; field: Field; refresh: () => void}) {
  const {t} = useText();
  const [value, setValue] = useState<string[]>();
  const trigger = useRef<HTMLButtonElement>(null);
  const returnToTrigger = useRef(false);
  useLayoutEffect(() => {
    if (value === undefined && returnToTrigger.current) {
      returnToTrigger.current = false;
      trigger.current?.focus();
    }
  }, [value]);
  const task = useTask();
  const label = t(`releases.${field}`);
  const current = readVersions(issue, field);
  function close() {
    setValue(undefined);
    returnToTrigger.current = true;
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!value || task.busy) return;
    void task.run(async () => {
      await patchIssue(issue.key, {extensions: {[field]: value}});
      close();
      refresh();
    });
  }
  return (
    <div className="issue-detail-row">
      <dt>{label}</dt>
      <dd>
        {value && issue.actions.includes('issue.edit') ? (
          <form className="issue-editor" onSubmit={submit} onKeyDown={event => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              close();
            }
          }}>
            <VersionPicker projectId={issue.projectId} label={label} value={value} onChange={setValue} multiple autoFocus hideLabel />
            <Notice error={task.error} />
            <div className="issue-actions">
              <button className="btn primary" type="submit" disabled={task.busy}>{t('issues.save')}</button>
              <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
            </div>
          </form>
        ) : (
          <div className="issue-inline-value">
            <VersionLinks projectId={issue.projectId} ids={current} />
            {issue.actions.includes('issue.edit') && (
              <button ref={trigger} className="issue-edit-trigger" type="button"
                aria-label={t('issues.editField', {field: label})}
                onClick={() => {task.clear(); setValue(current);}}>{t('issues.edit')}</button>
            )}
          </div>
        )}
      </dd>
    </div>
  );
}

export default issueVersionFields.map(field => ({
  id: field,
  Component: function VersionDetailField({issue, refresh}) {
    return <EditVersions issue={issue} field={field} refresh={refresh} />;
  },
})) satisfies IssueFieldExtension[];
