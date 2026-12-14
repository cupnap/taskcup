import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import {
  idSchema, sharedWorkflowCreateSchema, sharedWorkflowExportSchema, sharedWorkflowRenameSchema,
  type SharedWorkflowState, type SharedWorkflowSummary,
} from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { FilePicker } from '../../ui/FilePicker';
import { Dialog } from '../issue-config/controls';
import { WorkflowSchemeEditor } from './editor';
import { workflowFormValue } from './forms';
import { downloadWorkflow, newWorkflowScheme, schemePath, type WorkflowEditorChoices } from './scheme-api';
import { useWorkflowMigrationLocation, WorkflowMigrationProgress } from './scheme-migrations';
import './style.css';

export function WorkflowSchemesPage({detail = false}: {detail?: boolean}) {
  const {user} = useSession();
  if (!user?.actions?.includes('workflow.admin')) return <Notice error="FORBIDDEN" />;
  return detail ? <WorkflowSchemePage /> : <WorkflowSchemeList />;
}

function WorkflowSchemeList() {
  const {t, number} = useText();
  const navigate = useNavigate();
  const schemes = usePages<SharedWorkflowSummary>(schemePath);
  const [dialog, setDialog] = useState<'create' | 'import'>();
  function open(scheme: SharedWorkflowSummary) {
    setDialog(undefined);
    navigate(schemePath + '/' + scheme.id);
  }
  return <section className="wf-admin">
    <Title title={t('workflow.sharedTitle')}>
      <div className="wf-actions">
        <button className="btn" type="button" onClick={() => setDialog('import')}>{t('workflow.importJson')}</button>
        <button className="btn primary" type="button" onClick={() => setDialog('create')}>
          <Icon name="plus" />{t('workflow.newScheme')}
        </button>
      </div>
    </Title>
    <p className="muted wf-admin-intro">{t('workflow.sharedIntro')}</p>
    <Notice error={schemes.error} />
    {!schemes.loaded && !schemes.error && <Loading />}
    {schemes.loaded && !schemes.items.length &&
      <EmptyState icon="workflow" title={t('workflow.noSchemes')} hint={t('workflow.noSchemesHint')} />}
    {!!schemes.items.length && <div className="table-panel wf-scheme-table">
      <table>
        <thead><tr>
          <th scope="col">{t('workflow.name')}</th>
          <th scope="col">{t('workflow.schemeUsage')}</th>
        </tr></thead>
        <tbody>
          {schemes.items.map(scheme => <tr key={scheme.id}>
            <td>
              <Link to={schemePath + '/' + scheme.id}>{scheme.name}</Link>
              {scheme.description && <p className="muted">{scheme.description}</p>}
              {scheme.migrationId && <Badge text={t('workflow.transfer')} />}
            </td>
            <td>
              <span className="wf-scheme-count-label muted" aria-hidden="true">{t('workflow.schemeUsage')}</span>
              {number(scheme.projectCount)}
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>}
    {schemes.hasMore && <button className="text-btn" type="button" disabled={schemes.busy}
      onClick={schemes.more}>{t('workspace.more')}</button>}
    {dialog === 'create' && <MetadataDialog close={() => setDialog(undefined)} saved={open} />}
    {dialog === 'import' && <ImportSchemeDialog close={() => setDialog(undefined)} saved={open} />}
  </section>;
}

function WorkflowSchemePage() {
  const {schemeId} = useParams();
  const parsed = idSchema.safeParse(schemeId);
  // Exclude the query string from the route so the migration can be bookmarked.
  return parsed.success ? <WorkflowSchemeDetail key={parsed.data} path={schemePath + '/' + parsed.data} />
    : <Navigate replace to={schemePath} />;
}

function WorkflowSchemeDetail({path}: {path: string}) {
  const {user} = useSession();
  const {t, number} = useText();
  const navigate = useNavigate();
  const state = useResource<SharedWorkflowState>(path);
  const choices = useResource<WorkflowEditorChoices>(schemePath + '/types');
  const task = useTask();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const {migrationId, track} = useWorkflowMigrationLocation();
  const scheme = state.data;
  const focused = useRef(false);
  useEffect(() => {
    if (scheme && !focused.current) {
      heading.current?.focus();
      focused.current = true;
    }
  }, [scheme]);
  const canEdit = !!scheme && !scheme.migrationId;
  const canDelete = canEdit && !scheme?.projectCount;
  const activeMigration = migrationId ?? scheme?.migrationId;
  const error = state.error ?? choices.error;
  return <section className="wf-admin">
    <Link className="wf-back" to={schemePath}><Icon name="arrow" />{t('workflow.sharedTitle')}</Link>
    <Notice error={error ?? task.error} />
    {!error && (!scheme || !choices.data) && <Loading />}
    {scheme && <>
      <header className="wf-toolbar wf-admin-detail">
        <div>
          <h1 ref={heading} tabIndex={-1}>{scheme.name}</h1>
          {scheme.description && <p className="muted">{scheme.description}</p>}
        </div>
        <div className="wf-actions">
          <button className="btn" type="button" disabled={!canEdit} onClick={() => setEditing(true)}>{t('workflow.schemeDetails')}</button>
          <button className="btn" type="button" disabled={task.busy} onClick={() => void task.run(() => downloadWorkflow(path + '/export', scheme.id))}>{t('workflow.exportJson')}</button>
          {canDelete && <button className="text-btn danger" type="button" onClick={() => setDeleting(true)}>{t('workflow.removeScheme')}</button>}
        </div>
      </header>
      <p className="muted">{t('workflow.schemeProjectCount', {count: number(scheme.projectCount)})}</p>
      {activeMigration && <WorkflowMigrationProgress key={activeMigration} id={activeMigration}
        onComplete={state.refresh} dismiss={() => {
          track();
          heading.current?.focus();
        }} />}
      {choices.data && <WorkflowSchemeEditor remote={scheme} path={path} fieldPath={schemePath + '/fields'}
        screenPath="/admin/screens/screens" notificationEventPath="/notifications/custom-events" types={choices.data.types} resolutions={choices.data.resolutions}
        directory={{
          ...(user?.actions?.includes('permissions.admin') && {directory: '/permissions/directory'}),
          ...(user?.actions?.includes('webhook.manage') && {webhooks: '/admin/webhooks'}),
          ...(user?.actions?.includes('permission-levels.admin') && {securitySchemes: '/admin/issue-security-schemes'}),
          ...(user?.actions?.includes('issue-config.manage') && {priorities: '/admin/issue-config/priorities'}),
        }}
        shared={{projectCount: scheme.projectCount, onPublished: job => track(job.migrationId)}}
        editable={canEdit} refresh={state.refresh} />}
      {editing && <MetadataDialog scheme={scheme} close={() => setEditing(false)} saved={() => {
        setEditing(false);
        state.refresh();
      }} />}
      {deleting && <DeleteSchemeDialog scheme={scheme} path={path} close={() => setDeleting(false)}
        deleted={() => navigate(schemePath)} />}
    </>}
  </section>;
}

function DialogForm({title, close, submit, action, children, disabled = false, destructive = false}: {
  title: string;
  close: () => void;
  submit: (form: FormData) => Promise<void>;
  action: string;
  children?: ReactNode;
  disabled?: boolean;
  destructive?: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="wf-form" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      if (!disabled) void task.run(() => submit(data));
    }}>
      {children}
      <Notice error={task.error} />
      <div className="wf-actions">
        <button type="button" className="btn" disabled={task.busy} onClick={close} data-initial-focus={destructive || undefined}>{t('workflow.cancel')}</button>
        <button className={destructive ? 'btn danger' : 'btn primary'} disabled={disabled || task.busy}>{action}</button>
      </div>
    </form>
  </Dialog>;
}

function MetadataDialog({scheme, close, saved}: {
  scheme?: SharedWorkflowSummary;
  close: () => void;
  saved: (state: SharedWorkflowState) => void;
}) {
  const {t} = useText();
  return <DialogForm title={t(scheme ? 'workflow.schemeDetails' : 'workflow.newScheme')} close={close}
    action={t(scheme ? 'workflow.apply' : 'workflow.createScheme')} submit={async data => {
      const name = workflowFormValue(data, 'name');
      const description = workflowFormValue(data, 'description');
      const state = scheme
        ? await send<SharedWorkflowState>(schemePath + '/' + scheme.id, 'PATCH', sharedWorkflowRenameSchema,
          {name, description, version: scheme.version})
        : await send<SharedWorkflowState>(schemePath, 'POST', sharedWorkflowCreateSchema,
          {name, description, scheme: newWorkflowScheme(t('workflow.seedFlow'), [
            t('workflow.todo'), t('workflow.in_progress'), t('workflow.seedDone'),
          ])});
      saved(state);
    }}>
    <Input label={t('workflow.name')} required name="name" maxLength={120} defaultValue={scheme?.name} data-initial-focus />
    <Field label={t('workflow.description')}>
      <textarea name="description" rows={3} maxLength={2000} defaultValue={scheme?.description} />
    </Field>
  </DialogForm>;
}

function ImportSchemeDialog({close, saved}: {close: () => void; saved: (state: SharedWorkflowState) => void}) {
  const {t} = useText();
  const [file, setFile] = useState<File>();
  return <DialogForm title={t('workflow.importJson')} close={close} action={t('workflow.importScheme')} disabled={!file}
    submit={async data => {
      if (!file || file.size > 1024 * 1024) throw new RequestError('WORKFLOW_IMPORT_INVALID', 400);
      let content: unknown;
      try {content = JSON.parse(await file.text());} catch {throw new RequestError('WORKFLOW_IMPORT_INVALID', 400);}
      const parsed = sharedWorkflowExportSchema.safeParse(content);
      if (!parsed.success) throw new RequestError('WORKFLOW_IMPORT_INVALID', 400);
      const name = workflowFormValue(data, 'name').trim();
      const state = await send<SharedWorkflowState>(schemePath + '/import', 'POST', sharedWorkflowExportSchema, {
        ...parsed.data, name: name || parsed.data.name,
      });
      saved(state);
    }}>
    <FilePicker accept=".json,application/json" label={t('workflow.importFile')} hint="workflow.importHint"
      files={file ? [file] : undefined} onFiles={files => setFile(files[0])} testId="workflow-import-file" />
    <Input label={t('workflow.importName')} name="name" maxLength={120} />
  </DialogForm>;
}

function DeleteSchemeDialog({scheme, path, close, deleted}: {
  scheme: SharedWorkflowSummary;
  path: string;
  close: () => void;
  deleted: () => void;
}) {
  const {t} = useText();
  return <DialogForm title={t('workflow.removeScheme')} close={close} action={t('workflow.remove')}
    destructive submit={async () => {
      await command(path, 'DELETE');
      deleted();
    }}>
    <p>{t('workflow.confirmRemoveScheme', {name: scheme.name})}</p>
  </DialogForm>;
}
