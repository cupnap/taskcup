import { useState, type FormEvent } from 'react';
import type { Issue } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';
import { patchIssue } from '../issues/api';
import type { IssueFieldExtension } from '../issues/Fields';

export function pointsOf(issue: {extensions?: Record<string, unknown>}) {
  const points = issue.extensions?.storyPoints;
  return typeof points === 'number' ? points : null;
}

function StoryPointsField({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const {t, number} = useText();
  const [editing, setEditing] = useState(false);
  const edit = useTask();
  const points = pointsOf(issue);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = form.get('storyPoints');
    void edit.run(async () => {
      await patchIssue(issue.key, {extensions: {storyPoints: value === '' ? null : Number(value)}});
      setEditing(false);
      refresh();
    });
  }
  return (
    <div className="issue-detail-row">
      <dt>{t('boards.storyPoints')}</dt>
      <dd>
        {editing ? (
          <form className="issue-editor" onSubmit={submit}>
            <input name="storyPoints" type="number" min="0" step="any" defaultValue={points ?? ''} autoFocus
              aria-label={t('boards.storyPoints')} onKeyDown={(event) => {
                if (event.key === 'Escape') {event.stopPropagation(); setEditing(false);}
              }} />
            <Notice error={edit.error} />
            <div className="issue-actions">
              <button className="btn primary" type="submit" disabled={edit.busy}>{t('issues.save')}</button>
              <button className="btn" type="button" onClick={() => setEditing(false)}>{t('issues.cancel')}</button>
            </div>
          </form>
        ) : (
          <div className="issue-inline-value">
            <span>{points === null ? t('issues.none') : number(points)}</span>
            {issue.actions.includes('issue.edit') && (
              <button className="issue-edit-trigger" type="button"
                aria-label={t('issues.editField', {field: t('boards.storyPoints')})}
                onClick={() => setEditing(true)}>{t('issues.edit')}</button>
            )}
          </div>
        )}
      </dd>
    </div>
  );
}

export default [{id: 'storyPoints', Component: StoryPointsField}] satisfies IssueFieldExtension[];
