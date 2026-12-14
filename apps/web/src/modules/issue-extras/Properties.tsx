import { useEffect, useId, useState, type FormEvent } from 'react';
import { useOutletContext } from 'react-router-dom';
import { entityPropertyKeySchema, entityPropertyValueSchema, type Issue, type Project } from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issueFormText, issuePath, projectPath } from '../issues/api';
import { IssueDialog, More } from '../issues/common';
import { ProjectPage } from '../projects/Detail';

type PropertyKey = {key: string};
type Property = PropertyKey & {value: unknown};
type Change = {kind: 'add'} | {kind: 'view' | 'remove'; key: string};

export function IssueProperties({issue, version}: {issue: Issue; version: number}) {
  const {t} = useText();
  return <PropertyPanel path={issuePath(issue.key) + '/properties'} title={t('issue-extras.issueProperties')}
    editable={!issue.archived && issue.actions.includes('issue-extras.properties.edit') && issue.actions.includes('issue.edit')} version={version} collapsed />;
}

export function ProjectPropertySettings() {
  const {project} = useOutletContext<{project: Project}>();
  const {t} = useText();
  return (
    <ProjectPage>
      <PropertyPanel path={projectPath(project.id) + '/properties'} title={t('issue-extras.projectProperties')}
        editable={!project.archived && project.actions.includes('issue-extras.project-properties.edit')} />
    </ProjectPage>
  );
}

export function ProfileProperties() {
  const {user} = useSession();
  const {t} = useText();
  return user ? <PropertyPanel path={'/users/' + encodeURIComponent(user.id) + '/properties'}
    title={t('issue-extras.userProperties')} editable={user.actions?.includes('issue-extras.user-properties.edit') ?? false} collapsed /> : null;
}

function PropertyPanel({path, title, editable, version = 0, collapsed = false}: {
  path: string; title: string; editable: boolean; version?: number; collapsed?: boolean;
}) {
  const [open, setOpen] = useState(!collapsed);
  if (collapsed)
    return <details className="issue-extras-properties panel" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{title}</summary>
      {open && <PropertyRecords path={path} editable={editable} version={version} />}
    </details>;
  return (
    <section className="panel issue-extras-properties" aria-label={title}>
      <h2>{title}</h2>
      <PropertyRecords path={path} editable={editable} version={version} />
    </section>
  );
}

function PropertyRecords({path, editable, version}: {path: string; editable: boolean; version: number}) {
  const {t} = useText();
  const [revision, setRevision] = useState(0);
  const result = usePages<PropertyKey>(path, version + revision);
  const [change, setChange] = useState<Change>();
  const [focusTarget, setFocusTarget] = useState<string>();
  const controlsId = useId();
  const addId = controlsId + '-add';
  const buttonId = (kind: 'view' | 'remove', key: string) => controlsId + '-' + kind + '-' + encodeURIComponent(key);
  useEffect(() => {
    if (change || !focusTarget || (focusTarget !== addId && !result.loaded && !result.error)) return;
    // A live refresh can replace the opener while the editor is open.
    const frame = requestAnimationFrame(() => {
      const opener = document.getElementById(focusTarget) ?? document.getElementById(addId);
      opener?.focus();
      setFocusTarget(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [addId, change, focusTarget, result.error, result.loaded]);
  function close() {
    if (change) setFocusTarget(change.kind === 'add' ? addId : buttonId(change.kind, change.key));
    setChange(undefined);
  }
  return (
    <div className="issue-extras-property-items">
      {editable && <div className="issue-actions">
        <button type="button" className="btn issue-small-button" id={addId} onClick={() => setChange({kind: 'add'})}>
          <Icon name="plus" />{t('issue-extras.addProperty')}
        </button>
      </div>}
      {!result.loaded && !result.error && <Loading />}
      <Notice error={result.error} />
      {result.loaded && !result.items.length && <p className="issue-muted">{t('issue-extras.noProperties')} {t('issue-extras.propertyHint')}</p>}
      {result.items.length > 0 && <ul className="issue-extras-people">
        {result.items.map(({key}) => <li key={key}>
          <button type="button" className="text-btn issue-extras-property-key" id={buttonId('view', key)}
            onClick={() => setChange({kind: 'view', key})}>
            <code>{key}</code>
          </button>
          {editable && <button type="button" className="icon-btn" id={buttonId('remove', key)}
            aria-label={t('issue-extras.removeProperty', {key})} onClick={() => setChange({kind: 'remove', key})}>
            <Icon name="close" />
          </button>}
        </li>)}
      </ul>}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
      {change && <PropertyEditor path={path} change={change} editable={editable} close={close}
        saved={() => {setRevision((value) => value + 1); close();}} />}
    </div>
  );
}

function propertyPath(path: string, key: string) {
  return path + '/' + encodeURIComponent(key);
}

function PropertyEditor({path, change, editable, close, saved}: {
  path: string; change: Change; editable: boolean; close: () => void; saved: () => void;
}) {
  const {t} = useText();
  const value = useResource<Property>(change.kind === 'view' ? propertyPath(path, change.key) : null);
  const [malformed, setMalformed] = useState(false);
  const task = useTask();
  const removing = change.kind === 'remove';
  const adding = change.kind === 'add';
  const title = t(removing ? 'issues.remove' : adding ? 'issue-extras.addProperty' : editable ? 'issue-extras.editProperty' : 'issue-extras.properties');
  function cancel() {
    if (!task.busy) close();
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editable || task.busy) return;
    const form = new FormData(event.currentTarget);
    if (removing) {
      void task.run(async () => {await command(propertyPath(path, change.key), 'DELETE'); saved();});
      return;
    }
    const key = adding ? issueFormText(form, 'key').trim() : change.key;
    let data: unknown;
    try {
      data = JSON.parse(issueFormText(form, 'value'));
    } catch {
      setMalformed(true);
      return;
    }
    setMalformed(false);
    void task.run(async () => {
      const parsed = entityPropertyKeySchema.safeParse(key);
      if (!parsed.success) throw new RequestError('INVALID_INPUT', 400);
      await send(propertyPath(path, parsed.data), 'PUT', entityPropertyValueSchema, data);
      saved();
    });
  }
  return (
    <IssueDialog title={title} close={cancel}>
      <form className="issue-extras-form" onSubmit={submit}>
        {removing && <p>{t('issue-extras.removePropertyPrompt', {key: change.key})}</p>}
        {adding && <Input dir="ltr" label={t('issue-extras.propertyKey')} name="key" autoFocus maxLength={255} required />}
        {change.kind === 'view' && <code>{change.key}</code>}
        {change.kind === 'view' && !value.data && !value.error && <Loading />}
        {(adding || value.data) && <Field label={t('issue-extras.propertyValue')}>
          <textarea className="issue-extras-json" dir="ltr" name="value" rows={8} maxLength={32768} readOnly={!editable} required
            onChange={() => {if (malformed) setMalformed(false);}}
            aria-invalid={malformed || undefined}
            defaultValue={adding ? '{}' : JSON.stringify(value.data?.value, null, 2)} />
        </Field>}
        {malformed && <p className="notice error" role="alert">{t('issue-extras.invalidJson')}</p>}
        <Notice error={value.error ?? task.error} />
        <div className="issue-actions issue-actions-end">
          <button className="btn" type="button" disabled={task.busy} onClick={cancel}>{t(editable ? 'issues.cancel' : 'issues.close')}</button>
          {editable && (adding || removing || value.data) &&
            <button className={removing ? 'btn issue-delete-button' : 'btn primary'} type="submit" disabled={task.busy}>
              {t(removing ? 'issues.remove' : 'issues.save')}
            </button>}
        </div>
      </form>
    </IssueDialog>
  );
}
