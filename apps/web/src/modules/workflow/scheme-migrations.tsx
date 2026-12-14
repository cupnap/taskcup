import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { idSchema, type SharedWorkflowImpact, type SharedWorkflowMigration } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import {Dialog} from '../issue-config/controls';
import { schemePath, type WorkflowTypeMoves } from './scheme-api';

export function useWorkflowMigrationLocation() {
  const [params, setParams] = useSearchParams();
  const parsed = idSchema.safeParse(params.get('migration'));
  return {
    migrationId: parsed.success ? parsed.data : undefined,
    track(id?: string | null) {
      setParams(previous => {
        const next = new URLSearchParams(previous);
        if (id) next.set('migration', id);
        else next.delete('migration');
        return next;
      }, {replace: true, preventScrollReset: true});
    },
  };
}

const polling = {
  interval: 1000,
  until: (job?: SharedWorkflowMigration) => job?.state === 'completed' || job?.state === 'failed',
};
export function WorkflowMigrationProgress({id, dismiss, onComplete}: {
  id: string;
  dismiss: () => void;
  onComplete: () => void;
}) {
  const {t, number} = useText();
  const path = schemePath + '/migrations/' + id;
  const state = useResource<SharedWorkflowMigration>(path, polling);
  const task = useTask();
  const heading = useId();
  const completed = state.data?.state === 'completed';
  const onCompleteRef = useRef(onComplete);
  useEffect(() => {onCompleteRef.current = onComplete;}, [onComplete]);
  useEffect(() => {if (completed) onCompleteRef.current();}, [completed]);
  const job = state.data;
  const pending = job?.state === 'queued' || job?.state === 'running';
  return <aside className="panel wf-migration" aria-labelledby={heading}>
    <header className="wf-toolbar">
      <h3 id={heading}>{t('workflow.transfer')}</h3>
      {(completed || state.error) && <button type="button" className="text-btn" onClick={dismiss}>{t('workflow.hideTransfer')}</button>}
    </header>
    <Notice error={task.error ?? state.error} />
    {!job && !state.error && <Loading />}
    {job && <div className="wf-migration-state" role="status">
      <strong>{t(`workflow.transfer.${job.state}`)}</strong>
      <span className="muted">{t('workflow.transferred', {count: number(job.processed)})}</span>
    </div>}
    {pending && <progress aria-label={t('workflow.transfer')} />}
    {job?.state === 'failed' && <button type="button" className="btn" disabled={task.busy}
      onClick={() => void task.run(async () => {
        await command(path + '/retry', 'POST', {});
        state.refresh();
      })}>
      {t('workflow.resumeTransfer')}
    </button>}
  </aside>;
}

// A shared status may be missing in the same type in several projects. One
// portable replacement must be legal everywhere that the pair occurs.
type WorkflowMoveRequirement = SharedWorkflowImpact['requirements'][number];
function mergeRequirements(requirements: WorkflowMoveRequirement[]) {
  const unique = new Map<string, WorkflowMoveRequirement>();
  for (const entry of requirements) {
    const key = entry.typeId + '/' + entry.statusId;
    const previous = unique.get(key);
    unique.set(key, previous ? {
      ...previous,
      options: previous.options.filter(option => entry.options.some(candidate => candidate.id === option.id)),
    } : entry);
  }
  return [...unique.values()];
}

export function useWorkflowImpact(path: string | null) {
  const result = useResource<SharedWorkflowImpact>(path);
  const [selected, setSelected] = useState<{path: string | null; moves: WorkflowTypeMoves}>();
  const moves = selected?.path === path ? selected.moves : {};
  const requirements = mergeRequirements(result.data?.requirements ?? []);
  const replacements: WorkflowTypeMoves = {};
  for (const {typeId, statusId} of requirements) {
    const target = moves[typeId]?.[statusId];
    if (target) (replacements[typeId] ??= {})[statusId] = target;
  }
  return {
    moves: replacements,
    requirements,
    error: result.error,
    loading: !!path && !result.data && !result.error,
    ready: (!path || !!result.data) && requirements.every(entry =>
      entry.options.some(option => option.id === moves[entry.typeId]?.[entry.statusId])),
    set(typeId: string, statusId: string, target: string) {
      setSelected(previous => {
        const current = previous?.path === path ? previous.moves : {};
        return {path, moves: {...current, [typeId]: {...current[typeId], [statusId]: target}}};
      });
    },
    refresh: result.refresh,
  };
}

export function SharedWorkflowMoves({impact, disabled}: {impact: ReturnType<typeof useWorkflowImpact>; disabled: boolean}) {
  const {t} = useText();
  return <>
    {impact.loading && <Loading />}
    {impact.error && <>
      <Notice error={impact.error} />
      <button className="text-btn" type="button" onClick={impact.refresh}>{t('workspace.retry')}</button>
    </>}
    {!!impact.requirements.length && <p>{t('workflow.moveHint')}</p>}
    {impact.requirements.map(entry => <Field key={entry.typeId + '/' + entry.statusId}
      label={t('workflow.moveForType', {type: entry.typeName, status: entry.statusName})}>
      <select required disabled={disabled} value={impact.moves[entry.typeId]?.[entry.statusId] ?? ''}
        onChange={event => impact.set(entry.typeId, entry.statusId, event.target.value)}>
        <option value="">{t('workflow.chooseDestination')}</option>
        {entry.options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
    </Field>)}
  </>;
}

export function PublishSharedWorkflow({impactPath, projectCount, close, publish}: {
  impactPath: string;
  projectCount: number;
  close: () => void;
  publish: (moves: WorkflowTypeMoves) => Promise<void>;
}) {
  const {t, number} = useText();
  const task = useTask();
  const impact = useWorkflowImpact(impactPath);
  return <Dialog title={t('workflow.moveTitle')} close={close} busy={task.busy}>
    <form className="wf-form" onSubmit={event => {
      event.preventDefault();
      if (impact.ready) void task.run(() => publish(impact.moves));
    }}>
      <p>{t(projectCount ? 'workflow.confirmSharedPublish' : 'workflow.confirmUnusedPublish', {count: number(projectCount)})}</p>
      <SharedWorkflowMoves impact={impact} disabled={task.busy} />
      <Notice error={task.error} />
      {task.error && ['WORKFLOW_MOVE_REQUIRED', 'WORKFLOW_INVALID_MOVE'].includes(task.error) &&
        <button className="text-btn" type="button" onClick={impact.refresh}>{t('workflow.reloadMoves')}</button>}
      <div className="wf-actions">
        <button type="button" className="btn" onClick={close} disabled={task.busy} data-initial-focus>{t('workflow.cancel')}</button>
        <button className="btn primary" disabled={task.busy || !impact.ready}>{t('workflow.publish')}</button>
      </div>
    </form>
  </Dialog>;
}
