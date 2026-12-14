import {useId, type Ref} from 'react';
import type {ImportJob} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {Dialog} from '../issue-config/controls';

export function importJobFinished(job: ImportJob | undefined) {
  return job?.state === 'ready' || job?.state === 'completed' || job?.state === 'cancelled' || job?.state === 'failed';
}

export function ImportProgress({job, Heading, headingRef, disabled, onCancel}: {
  job: ImportJob;
  Heading: 'h2'|'h3';
  headingRef: Ref<HTMLHeadingElement>;
  disabled: boolean;
  onCancel: () => void;
}) {
  const {t,number} = useText();
  const id = useId();
  const done = importJobFinished(job);
  const importing = job.mode === 'import';
  const errors = importing ? Math.max(0, job.processed - job.created - job.updated - job.skipped) : 0;
  return <section className="panel import-card" aria-labelledby={id}>
    <div className="import-progress-heading">
      <Heading id={id} ref={headingRef} tabIndex={-1}>{t(importing ? 'import.progress' : 'import.validation')}</Heading>
      <span className="import-state" data-state={job.state} role="status">{t(`import.state.${job.state}`)}</span>
    </div>
    {!done && <progress data-testid="import-progress" aria-label={t(importing ? 'import.progress' : 'import.validation')}
      value={job.total || job.processed ? job.processed : undefined} max={Math.max(job.total,job.processed,1)} />}
    {importing && <>
      <p className="muted">{t('import.progressCount',{processed:number(job.processed),total:number(job.total)})}</p>
      <dl className="import-entities">
        <div><dt>{t('import.created')}</dt><dd>{number(job.created)}</dd></div>
        {job.updated > 0 && <div><dt>{t('import.updated')}</dt><dd>{number(job.updated)}</dd></div>}
        <div><dt>{t('import.skipped')}</dt><dd>{number(job.skipped)}</dd></div>
        <div><dt>{t('import.failedRows')}</dt><dd>{number(errors)}</dd></div>
      </dl>
    </>}
    {job.errorCode && <Notice error={job.errorCode} />}
    {!done && <div className="button-row">
      <button className="btn" type="button" disabled={disabled} onClick={onCancel}>{t('import.cancel')}</button>
    </div>}
  </section>;
}

export function RunImportDialog({job, busy, error, onRun, close}: {
  job: ImportJob;
  busy: boolean;
  error?: string;
  onRun: () => void;
  close: () => void;
}) {
  const {t,number} = useText();
  const report = job.report;
  const valid = report?.valid ?? 0;
  return <Dialog title={t('import.start')} busy={busy} close={close}>
    <div className="stack">
      <p>{valid ? t('import.runConfirmation',{count:number(valid)}) : t('import.runEntitiesConfirmation')}</p>
      {!!report?.problemCount && <p>{t('import.runWithProblems')}</p>}
      <Notice error={error} />
      <div className="button-row">
        <button className="btn" type="button" disabled={busy} onClick={close} data-initial-focus>{t('workspace.cancel')}</button>
        <button className="btn primary" type="button" disabled={busy} onClick={onRun}>{t('import.start')}</button>
      </div>
    </div>
  </Dialog>;
}
