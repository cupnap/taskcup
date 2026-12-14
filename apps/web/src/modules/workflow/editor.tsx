import {WorkflowWorkspace} from './WorkflowWorkspace';
import { useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import {
  sharedWorkflowPublishSchema,
  workflowDraftSchema,
  workflowPublishSchema,
  workflowSchemeSchema,
  type IssueOptions,
  type Project,
  type SharedWorkflowAssociation,
  type WorkflowState,
  type WorkflowScheme,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Field, Loading, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { useResource, useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';
import type {Flow} from './diagram';
import { EdgeForm, FlowForm, StatusForm } from './forms';
import {migrationSources} from './migration-sources';
import type { RuleDirectory } from './rule-controls';
import {ApprovalForm, approvalTypeIds, withApproval} from './approval-form';
import type { WorkflowQueued, WorkflowResolutionChoice, WorkflowTypeChoice, WorkflowTypeMoves } from './scheme-api';
import { ProjectWorkflowAssociation } from './scheme-project';
import { PublishSharedWorkflow } from './scheme-migrations';
import './style.css';

export {migrationSources} from './migration-sources';

export function WorkflowEditor() {
  const { project, base } = useOutletContext<{ project: Project; base: string }>();
  const path = base + '/workflow';
  const config = useResource<WorkflowState>(path);
  const options = useResource<IssueOptions>(path + '/issue-options');
  const association = useResource<SharedWorkflowAssociation>(path + '/scheme');
  function refresh() {
    config.refresh();
    options.refresh();
    association.refresh();
  }
  useProjectEvents(
    project.actions.includes('project.view') ? project.id : undefined,
    (event) => {
      if (event.type === 'workflow.published' || event.type === 'workflow.shared.changed' || event.type === 'issue-config.project.changed') refresh();
    },
    refresh,
  );
  const error = config.error ?? options.error ?? association.error;
  if (error) return <Notice error={error} />;
  if (!config.data || !options.data || !association.data) return <Loading />;
  const editable = project.actions.includes('workflow.manage') && !association.data.schemeId && !association.data.migrationId;
  return (
    <div className="wf-editor">
      <ProjectWorkflowAssociation path={path} project={project} association={association.data} refresh={refresh} />
      <WorkflowSchemeEditor
        key={`${project.id}/${editable}`}
        remote={config.data}
        approvalProjectId={project.id}
        path={path}
        fieldPath={path + '/custom-fields'}
        screenPath={base + '/screens/workflow'}
        notificationEventPath={path + '/notification-events'}
        types={options.data.types}
        priorities={options.data.priorities}
        directory={{
          projectId: project.id,
          ...(project.actions.includes('permissions.manage') && {
            directory: base + '/permissions/directory',
            levels: base + '/permission-levels',
          }),
          ...(project.actions.includes('webhook.project.manage') && {webhooks: base + '/webhooks'}),
          ...(project.actions.includes('components.view') && {components: base + '/components/options'}),
        }}
        resolutions={options.data.resolutions ?? []}
        refresh={refresh}
        editable={editable}
      />
    </div>
  );
}

type Modal = { kind: 'flow' | 'status' | 'edge'; index?: number } | {kind: 'approval'; index: number} | { kind: 'publish' };

function withoutStatus(flow: Flow, id: string): Flow {
  const statusIds = flow.statusIds.filter(status => status !== id);
  return {
    ...flow,
    statusIds,
    initialStatusId: flow.initialStatusId === id ? statusIds[0]! : flow.initialStatusId,
    transitions: flow.transitions.filter(edge => edge.from !== id && edge.to !== id),
    ...(flow.approvals && {approvals: flow.approvals.filter(step =>
      ![step.statusId, step.approvedStatusId, step.declinedStatusId].includes(id))}),
  };
}

function workflowTitles({statuses}: WorkflowScheme) {
  const find = (id: string) => statuses.find(status => status.id === id);
  return {
    title(id: string) {
      const status = find(id);
      return status?.displayName ?? status?.name;
    },
    transitionTitle(edge: Flow['transitions'][number]) {
      const target = find(edge.to);
      return target?.name === edge.name ? target.displayName ?? edge.name : edge.name;
    },
  };
}

export function WorkflowSchemeEditor({
  remote,
  path,
  fieldPath,
  screenPath,
  notificationEventPath,
  types,
  resolutions,
  priorities = [],
  directory = {},
  refresh,
  editable,
  shared,
  approvalProjectId,
}: {
  remote: WorkflowState;
  path: string;
  fieldPath: string;
  screenPath: string;
  notificationEventPath: string;
  types: WorkflowTypeChoice[];
  resolutions: WorkflowResolutionChoice[];
  priorities?: IssueOptions['priorities'];
  directory?: RuleDirectory;
  refresh: () => void;
  editable: boolean;
  approvalProjectId?: string;
  shared?: {projectCount: number; onPublished: (job: WorkflowQueued) => void};
}) {
  const { t, number } = useText();
  const [lastSave, setLastSave] = useState<WorkflowState>();
  const server = lastSave && lastSave.version > remote.version ? lastSave : remote;
  const [local, setLocal] = useState<{ version: number; scheme: WorkflowScheme }>();
  const [chosen, setChosen] = useState<string>();
  const [modal, setModal] = useState<Modal>();
  const [typeMoves, setTypeMoves] = useState<WorkflowTypeMoves>({});
  const task = useTask();
  const scheme = local?.scheme ?? server.draft ?? server.live;
  const drafting = !!local || !!server.draft;
  const editing = editable && drafting;
  const flow =
    scheme.workflows.find((w) => w.id === chosen) ?? scheme.workflows.find((w) => !w.typeIds.length)!;
  const statuses = flow.statusIds.flatMap((id) => scheme.statuses.filter((s) => s.id === id));
  const stale = !!local && local.version !== server.version;
  const {title, transitionTitle} = workflowTitles(scheme);
  const close = () => setModal(undefined);
  function change(next: WorkflowScheme) {
    const valid = workflowSchemeSchema.safeParse(next);
    if (!valid.success) return false;
    setLocal({ scheme: valid.data, version: local?.version ?? server.version });
    return true;
  }
  function changeFlow(next: Flow, all = scheme.statuses) {
    const workflows = scheme.workflows.map((w) => (w.id === next.id ? next : w));
    return change({
      statuses: all.filter((s) => workflows.some((w) => w.statusIds.includes(s.id))),
      workflows,
    });
  }
  async function writeDraft() {
    const state = await send<WorkflowState>(path + '/draft', 'PUT', workflowDraftSchema, {
      version: local?.version ?? server.version,
      scheme,
    });
    setLastSave(state);
    setLocal(undefined);
    if (shared) refresh();
    return state;
  }
  async function publish(moves: WorkflowTypeMoves) {
    const state = local ? await writeDraft() : server;
    const input = {version: state.version, typeMoves: moves};
    if (shared) {
      const job = await send<WorkflowQueued>(path + '/publish', 'POST', sharedWorkflowPublishSchema, input);
      close();
      shared.onPublished(job);
    } else {
      const published = await send<WorkflowState>(path + '/publish', 'POST', workflowPublishSchema, input);
      setLastSave(published);
      close();
    }
    refresh();
  }
  function removeFlow() {
    if (!window.confirm(t('workflow.removeFlow'))) return;
    const workflows = scheme.workflows.filter((w) => w.id !== flow.id);
    if (
      change({
        workflows,
        statuses: scheme.statuses.filter((s) => workflows.some((w) => w.statusIds.includes(s.id))),
      })
    )
      close();
    else return false;
  }
  function removeStatus(id: string) {
    if (!window.confirm(t('workflow.removeStatus'))) return;
    if (changeFlow(withoutStatus(flow, id))) close();
    else return false;
  }
  const lost = modal?.kind === 'publish' && !shared ? migrationSources(server.live, scheme, types) : [];
  const modeLabel = local ? 'workflow.unsaved' : server.draft ? 'workflow.draft' : 'workflow.active';
  return (
    <div className="wf-editor">
      <header className="wf-toolbar">
        <div className="wf-title">
          <h2>{t('workflow.editor')}</h2>
          <span className={'wf-mode ' + (drafting ? 'is-draft' : '')}>{t(modeLabel)}</span>
        </div>
        {editable && <div className="wf-actions">
          {!editing ? (
            <button
              type="button"
              className="btn primary"
              disabled={task.busy}
              onClick={() =>
                void task.run(async () => {
                  await writeDraft();
                })
              }
            >
              {t('workflow.createDraft')}
            </button>
          ) : (
            <>
              {local && (
                <button
                  type="button"
                  className="text-btn"
                  disabled={task.busy}
                  onClick={() => setLocal(undefined)}
                >
                  {t('workflow.discard')}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={task.busy || stale || !local}
                onClick={() =>
                  void task.run(async () => {
                    await writeDraft();
                  }, 'workspace.saved')
                }
              >
                {t('workflow.saveDraft')}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={task.busy || stale}
                onClick={() => {
                  setTypeMoves({});
                  if (local && shared) {
                    void task.run(async () => {
                      await writeDraft();
                      setModal({kind: 'publish'});
                    });
                  } else setModal({kind: 'publish'});
                }}
              >
                {t('workflow.publish')}
              </button>
            </>
          )}
        </div>}
      </header>
      <Notice {...task} />
      {(stale || task.error === 'WORKFLOW_STALE') && (
        <p className="notice error">
          {t('workflow.stale')}{' '}
          <button
            className="text-btn"
            onClick={() => {
              setLocal(undefined);
              task.clear();
              refresh();
            }}
          >
            {t('workflow.reload')}
          </button>
        </p>
      )}
      <WorkflowWorkspace flow={flow} statuses={statuses} workflows={scheme.workflows} types={types}
        editing={editing} choose={setChosen} edit={()=>setModal({kind:'flow',index:0})} create={()=>setModal({kind:'flow'})}/>
      <div className="wf-tables">
        <section className="wf-section">
          <header>
            <h3>
              {t('workflow.statuses')} <span>{number(statuses.length)}</span>
            </h3>
            {editing && (
              <button className="text-btn" onClick={() => setModal({ kind: 'status' })}>
                <Icon name="plus" />
                {t('workflow.newStatus')}
              </button>
            )}
          </header>
          <ul className="wf-statuses">
            {statuses.map((s, i) => (
              <li key={s.id}>
                <i className="wf-dot" style={{ background: s.color }} />
                <div>
                  <strong>{s.displayName ?? s.name}</strong>
                  <small>
                    {t(`workflow.${s.category}`)}
                    {flow.approvals?.some(step => step.statusId === s.id) && <span className="wf-separator">{t('workflow.approvals')}</span>}
                    {s.id === flow.initialStatusId && (
                      <span className="wf-separator">{t('workflow.initial')}</span>
                    )}
                  </small>
                </div>
                {editing && <div className="wf-actions">
                  <button type="button" className="text-btn" onClick={() => setModal({kind: 'approval', index: i})}
                    aria-label={t('workflow.approvalEdit') + ' ' + s.name}>{t('workflow.approvals')}</button>
                  <button
                    className="text-btn"
                    aria-label={t('workflow.editStatus') + ' ' + (s.displayName ?? s.name)}
                    onClick={() => setModal({ kind: 'status', index: i })}
                  >
                    {t('workflow.edit')}
                  </button>
                </div>}
              </li>
            ))}
          </ul>
        </section>
        <section className="wf-section">
          <header>
            <h3>
              {t('workflow.edges')} <span>{number(flow.transitions.length)}</span>
            </h3>
            {editing && (
              <button className="text-btn" onClick={() => setModal({ kind: 'edge' })}>
                <Icon name="plus" />
                {t('workflow.newEdge')}
              </button>
            )}
          </header>
          {!flow.transitions.length ? (
            <p className="wf-empty">{t('workflow.empty')}</p>
          ) : (
            <div className="table-scroll">
              <table className="wf-edges">
                <thead>
                  <tr>
                    <th>{t('workflow.name')}</th>
                    <th>{t('workflow.from')}</th>
                    <th>{t('workflow.to')}</th>
                  </tr>
                </thead>
                <tbody>
                  {flow.transitions.map((e, i) => (
                    <tr key={i}>
                      <td>
                        {editing ? (
                          <button
                            type="button"
                            className="text-btn"
                            onClick={() => setModal({ kind: 'edge', index: i })}
                          >
                            {transitionTitle(e)}
                          </button>
                        ) : (
                          <strong>{transitionTitle(e)}</strong>
                        )}
                      </td>
                      <td>{e.from ? title(e.from) : t('workflow.any')}</td>
                      <td>{title(e.to)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
      {modal?.kind === 'approval' && statuses[modal.index] && <ApprovalForm flow={flow} statuses={statuses}
        status={statuses[modal.index]!} projectId={approvalProjectId} fieldPath={fieldPath}
        typeIds={approvalTypeIds(flow, types, scheme)} close={() => setModal(undefined)}
        save={step => changeFlow(withApproval(flow, statuses[modal.index]!.id, step))}/>}
      {modal?.kind === 'flow' && (
        <FlowForm
          flow={modal.index === undefined ? undefined : flow}
          scheme={scheme}
          types={types}
          close={close}
          remove={modal.index !== undefined && flow.typeIds.length ? removeFlow : undefined}
          save={(next) => {
            const workflows =
              modal.index === undefined
                ? [...scheme.workflows, next]
                : scheme.workflows.map((w) => (w.id === flow.id ? next : w));
            if (!change({ ...scheme, workflows })) return false;
            setChosen(next.id);
            return true;
          }}
        />
      )}
      {modal?.kind === 'status' && (
        <StatusForm
          status={modal.index === undefined ? undefined : statuses[modal.index]}
          remove={
            modal.index !== undefined && statuses.length > 1
              ? () => removeStatus(statuses[modal.index!]!.id)
              : undefined
          }
          others={scheme.statuses.filter((s) => !flow.statusIds.includes(s.id))}
          directory={directory}
          close={close}
          save={(next) => {
            const all = scheme.statuses.some((s) => s.id === next.id)
              ? scheme.statuses.map((s) => (s.id === next.id ? next : s))
              : [...scheme.statuses, next];
            return changeFlow({ ...flow, statusIds: [...new Set([...flow.statusIds, next.id])] }, all);
          }}
        />
      )}
      {modal?.kind === 'edge' && (
        <EdgeForm
          edge={modal.index === undefined ? undefined : flow.transitions[modal.index]}
          remove={
            modal.index === undefined
              ? undefined
              : () => {
                  if (
                    changeFlow({ ...flow, transitions: flow.transitions.filter((_, i) => i !== modal.index) })
                  )
                    close();
                }
          }
          statuses={statuses}
          ruleStatuses={scheme.statuses}
          resolutions={resolutions}
          priorities={priorities}
          directory={directory}
          typeIds={
            flow.typeIds.length
              ? flow.typeIds
              : types
                  .filter((type) => !scheme.workflows.some((w) => w.typeIds.includes(type.id)))
                  .map((type) => type.id)
          }
          fieldPath={fieldPath}
          screenPath={screenPath}
          notificationEventPath={notificationEventPath}
          close={close}
          save={(edge) =>
            changeFlow({
              ...flow,
              transitions:
                modal.index === undefined
                  ? [...flow.transitions, edge]
                  : flow.transitions.map((e, i) => (i === modal.index ? edge : e)),
            })
          }
        />
      )}
      {modal?.kind === 'publish' && shared && <PublishSharedWorkflow
        impactPath={path + '/impact'}
        projectCount={shared.projectCount}
        close={close}
        publish={publish}
      />}
      {modal?.kind === 'publish' && !shared && (
        <IssueDialog
          title={t('workflow.moveTitle')}
          close={() => {
            if (!task.busy) close();
          }}
        >
          <form
            className="wf-form"
            onSubmit={(event) => {
              event.preventDefault();
              void task.run(() => publish(typeMoves));
            }}
          >
            <p>{t('workflow.confirmPublish')}</p>
            {lost.length > 0 && <p>{t('workflow.moveHint')}</p>}
            {lost.map(({ type, source, destinations }) => (
              <Field
                key={type.id + source.id}
                label={t('workflow.moveForType', { type: type.name, status: source.displayName ?? source.name })}
              >
                <select
                  value={typeMoves[type.id]?.[source.id] ?? ''}
                  onChange={(event) => {
                    const target = event.target.value;
                    setTypeMoves((previous) => {
                      const moves = { ...previous[type.id] };
                      if (target) moves[source.id] = target;
                      else delete moves[source.id];
                      return { ...previous, [type.id]: moves };
                    });
                  }}
                >
                  <option value="">{t('workflow.noMove')}</option>
                  {destinations.map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.displayName ?? target.name}
                    </option>
                  ))}
                </select>
              </Field>
            ))}
            <Notice error={task.error} />
            <div className="wf-actions">
              <button type="button" className="btn" onClick={close} disabled={task.busy}>
                {t('workflow.cancel')}
              </button>
              <button className="btn primary" disabled={task.busy}>
                {t('workflow.publish')}
              </button>
            </div>
          </form>
        </IssueDialog>
      )}
    </div>
  );
}
