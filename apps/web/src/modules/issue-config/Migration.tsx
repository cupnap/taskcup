import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { idSchema, type IssueConfigMigration } from '@taskcup/shared';
import { command, get, RequestError } from '../../client';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { codeOf, useTask } from '../../ui/hooks';
import { catalogPath } from './controls';

export function useMigrationLocation() {
  const [params, setParams] = useSearchParams();
  const parsed = idSchema.safeParse(params.get('migration'));
  const migrationId = parsed.success ? parsed.data : undefined;
  function track(id?: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (id) next.set('migration', id);
      else next.delete('migration');
      return next;
    }, {replace: true, preventScrollReset: true});
  }
  return {migrationId, track};
}

export function MigrationProgress({id, dismiss, onComplete, path = catalogPath + '/migrations/' + id, retryable = true}: {
  id: string; dismiss: () => void; onComplete?: () => void; path?: string; retryable?: boolean;
}) {
  const {t, number} = useText();
  const heading = useId();
  const [job, setJob] = useState<IssueConfigMigration>();
  const [error, setError] = useState<string>();
  const [pollVersion, resume] = useState(0);
  const task = useTask();
  const completed = useRef(onComplete);
  useEffect(() => { completed.current = onComplete; }, [onComplete]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    function poll() {
      void get<IssueConfigMigration>(path).then(current => {
        if (!active) return;
        setJob(current);
        setError(undefined);
        if (current.state === 'queued' || current.state === 'running') timer = setTimeout(poll, 1000);
        if (current.state === 'completed') completed.current?.();
      }, cause => {
        if (!active) return;
        setError(codeOf(cause));
        if (!(cause instanceof RequestError) || ![400, 401, 403, 404].includes(cause.status))
          timer = setTimeout(poll, 2500);
      });
    }
    poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [path, pollVersion]);

  const pending = job?.state === 'queued' || job?.state === 'running';
  return <aside className="panel issue-config-migration" aria-labelledby={heading}>
    <div className="issue-config-migration-heading">
      <h3 id={heading}>{t('issue-config.migrationTitle')}</h3>
      <button type="button" className="text-btn" onClick={dismiss}>{t('issue-config.migrationHide')}</button>
    </div>
    <Notice error={error} />
    {!job && !error && <Loading />}
    {job && <>
      <div className="issue-config-migration-status">
        <p role="status"><strong>{t(`issue-config.migration.${job.state}`)}</strong></p>
        <p className="muted">{t('issue-config.migrationCount', {done: number(job.processed), total: number(job.total)})}</p>
      </div>
      {pending && <>
        <progress aria-label={t('issue-config.migrationTitle')} value={job.processed} max={job.total} />
        <p className="muted">{t('issue-config.migrationRunningHint')}</p>
      </>}
      {job.state === 'failed' && <div>
        <p className="muted">{t('issue-config.migrationFailedHint')}</p>
        {retryable && <button type="button" className="btn" disabled={task.busy} onClick={() => void task.run(async () => {
          await command(path + '/retry', 'POST', {});
          setJob({...job, state: 'queued', errorCode: null});
          resume(previous => previous + 1);
        })}>{t('issue-config.migrationRetry')}</button>}
        <Notice error={task.error} />
      </div>}
    </>}
  </aside>;
}
