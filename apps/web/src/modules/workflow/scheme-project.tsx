import { useState } from 'react';
import { Link } from 'react-router-dom';
import { sharedWorkflowAttachSchema, type Project, type SharedWorkflowAssociation, type SharedWorkflowSummary } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Loading, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { usePages, useTask } from '../../ui/hooks';
import { Dialog } from '../issue-config/controls';
import { downloadWorkflow, schemePath, type WorkflowQueued } from './scheme-api';
import { SharedWorkflowMoves, useWorkflowImpact, useWorkflowMigrationLocation, WorkflowMigrationProgress } from './scheme-migrations';

export function ProjectWorkflowAssociation({path, project, association, refresh}: {
  path: string;
  project: Project;
  association: SharedWorkflowAssociation;
  refresh: () => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const admin = !!user?.actions?.includes('workflow.admin');
  const exportTask = useTask();
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const {migrationId, track} = useWorkflowMigrationLocation();
  const activeMigration = migrationId ?? association.migrationId;
  return <>
    <section className="panel wf-association">
      <div className="wf-toolbar">
        <div className="wf-association-copy">
          <h3>{t('workflow.schemeLabel')}</h3>
          <p>{association.schemeId && admin
            ? <Link to={schemePath + '/' + association.schemeId}>{association.name}</Link>
            : association.name ?? t('workflow.projectLocal')}</p>
        </div>
        {admin && <div className="wf-actions">
          <button className="btn" type="button" disabled={exportTask.busy || !!association.migrationId}
            onClick={() => void exportTask.run(() => downloadWorkflow(path + '/scheme/export', project.id))}>
            {t('workflow.exportJson')}
          </button>
          {!project.archived && <button className="btn" type="button" disabled={!!association.migrationId}
            onClick={() => {setSaved(false); setOpen(true);}}>
            {t('workflow.switchScheme')}
          </button>}
        </div>}
      </div>
      <p className="muted">{t('workflow.companyManaged')}</p>
      {association.schemeId && <p className="muted">{t(admin ? 'workflow.sharedEditHint' : 'workflow.sharedReadOnly')}</p>}
      {association.migrationId && !admin && <p role="status">{t('workflow.transfer.running')}</p>}
      <Notice error={exportTask.error} success={saved ? 'workspace.saved' : undefined} />
    </section>
    {open && <ChangeProjectScheme path={path} association={association} close={() => setOpen(false)}
      changed={job => {
        setOpen(false);
        if (job.migrationId) track(job.migrationId);
        else {track(); setSaved(true);}
        refresh();
      }} />}
    {admin && activeMigration && <WorkflowMigrationProgress id={activeMigration} key={activeMigration}
      onComplete={refresh} dismiss={() => track()} />}
  </>;
}

function ChangeProjectScheme({path, association, close, changed}: {
  path: string;
  association: SharedWorkflowAssociation;
  close: () => void;
  changed: (job: WorkflowQueued) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const schemes = usePages<SharedWorkflowSummary>(schemePath);
  const [selected, setSelected] = useState(association.schemeId ?? '');
  const sameScheme = selected === (association.schemeId ?? '');
  const impact = useWorkflowImpact(selected && !sameScheme
    ? path + '/scheme/impact?schemeId=' + encodeURIComponent(selected)
    : null);
  return <Dialog title={t('workflow.switchScheme')} close={close} busy={task.busy}>
    <form className="wf-form" onSubmit={event => {
      event.preventDefault();
      if (!sameScheme && schemes.loaded && impact.ready) void task.run(async () => {
        const job = await send<WorkflowQueued>(path + '/scheme', 'PUT', sharedWorkflowAttachSchema,
          {schemeId: selected || null, typeMoves: impact.moves});
        changed(job);
      });
    }}>
      <p>{t('workflow.chooseSchemeHint')}</p>
      <Field label={t('workflow.schemeLabel')}>
        <select disabled={task.busy || !schemes.loaded} value={selected} onChange={event => {
          setSelected(event.target.value);
          task.clear();
        }}>
          <option value="">{t('workflow.projectLocal')}</option>
          {association.schemeId && !schemes.items.some(scheme => scheme.id === association.schemeId) &&
            <option value={association.schemeId}>{association.name}</option>}
          {schemes.items.map(scheme =>
            <option key={scheme.id} value={scheme.id} disabled={!!scheme.migrationId}>{scheme.name}</option>)}
        </select>
      </Field>
      {!schemes.loaded && !schemes.error && <Loading />}
      <Notice error={schemes.error} />
      {schemes.hasMore && <button className="text-btn" type="button" disabled={schemes.busy}
        onClick={schemes.more}>{t('workspace.more')}</button>}
      {!sameScheme && !selected && <p>{t('workflow.detachHint')}</p>}
      {selected && <SharedWorkflowMoves impact={impact} disabled={task.busy} />}
      <Notice error={task.error} />
      {task.error && ['WORKFLOW_MOVE_REQUIRED', 'WORKFLOW_INVALID_MOVE'].includes(task.error) &&
        <button className="text-btn" type="button" onClick={impact.refresh}>{t('workflow.reloadMoves')}</button>}
      <div className="wf-actions">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('workflow.cancel')}</button>
        <button className="btn primary" disabled={sameScheme || !schemes.loaded || task.busy || !impact.ready}>
          <Icon name="link" />{t('workflow.applyScheme')}
        </button>
      </div>
    </form>
  </Dialog>;
}
