import {useEffect, useRef, useState} from 'react';
import {Link, useParams} from 'react-router-dom';
import {idSchema, type BulkTask} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useBulkTaskEvents} from '../../realtime';
import {Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {bulkTaskFinished, bulkTaskPath, cancelBulkTask} from './api';

const polling = {interval: 1200, until: bulkTaskFinished};

export function BulkTaskPage() {
  const {t} = useText();
  const id = idSchema.safeParse(useParams().taskId);
  return <section className="bulk-task-page">
    <Title title={t('bulk.taskHeading')} />
    {id.success ? <BulkTaskReport key={id.data} id={id.data} /> : <Notice error="NOT_FOUND" />}
  </section>;
}

export function BulkTaskReport({id, initial, complete, close}: {
  id:string; initial?:BulkTask; complete?:() => void; close?:() => void;
}) {
  const {t, number, errorText} = useText();
  const [cancelled, setCancelled] = useState<BulkTask>();
  const report = useResource<BulkTask>(bulkTaskPath(id),polling);
  const [latest,setLatest] = useState(initial);
  useEffect(() => {if (report.data) setLatest(report.data);},[report.data]);
  const current = cancelled ?? report.data ?? latest;
  const done = bulkTaskFinished(current);
  const cancel = useTask();
  const completed = useRef(false);
  useBulkTaskEvents(done ? undefined : id,report.refresh);
  useEffect(() => {
    if (done && !completed.current) {
      completed.current = true;
      complete?.();
    }
  },[done,complete]);

  if (report.error === 'NOT_FOUND' || report.error === 'UNAUTHENTICATED') return <Notice error={report.error} />;
  if (!current) return report.error ? <Notice error={report.error} /> : <Loading />;
  const {state, total, processed, succeeded, results} = current;
  const completedWithErrors = state === 'completed' && processed > succeeded;
  return <div className="bulk-report">
    <div className="bulk-report-overview">
      <div className="bulk-report-heading">
        <h3>{t(`bulk.${current.kind}`)}</h3>
        <span className="bulk-state" data-state={completedWithErrors ? 'partial' : state}>
          {t(completedWithErrors ? 'bulk.completedWithErrors' : `bulk.${state}`)}
        </span>
      </div>
      <p role="status">{t('bulk.progress',{processed:number(processed),total:number(total)})}</p>
      <progress aria-label={t('bulk.status')} value={processed} max={total || 1} />
      <ul className="bulk-outcomes">
        <li>{t('bulk.doneCount',{count:number(succeeded)})}</li>
        <li>{t('bulk.errorCount',{count:number(processed-succeeded)})}</li>
        {processed < total && <li>{t('bulk.remainingCount',{count:number(total-processed)})}</li>}
      </ul>
      {!done && <p className="muted">{t('bulk.queueHint')}</p>}
    </div>
    <Notice error={report.error ?? cancel.error} />
    {results.length > 0 ? <div className="bulk-results" role="region" tabIndex={0} aria-label={t('bulk.outcome')}>
      <table>
        <thead><tr><th scope="col">{t('bulk.workItem')}</th><th scope="col">{t('bulk.outcome')}</th></tr></thead>
        <tbody>{results.map(({index,key,errorCode}) => <tr key={index}>
          <td>{key && current.kind !== 'delete' ? <Link to={issuePage(key)}>{key}</Link> :
            key ?? t('bulk.row',{index:number(index+1)})}</td>
          <td className={errorCode ? 'bulk-error-text' : undefined}>
            <Icon name={errorCode ? 'info' : 'checkSquare'} />{errorCode ? errorText(errorCode) : t('bulk.success')}
          </td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="muted">{t(total > 0 ? 'bulk.emptyReport' : 'bulk.nothingToProcess')}</p>}
    <div className="bulk-footer">
      {!done && <button className="btn" type="button" disabled={cancel.busy} title={t('bulk.cancelHint')} onClick={() => {
        void cancel.run(async () => setCancelled(await cancelBulkTask(id)));
      }}>{t('bulk.cancel')}</button>}
      {close && <>
        <Link className="btn" to={bulkTaskPath(id)} onClick={close}>{t('bulk.taskPage')}</Link>
        <button className="btn primary" type="button" onClick={close}>{t('issues.close')}</button>
      </>}
    </div>
  </div>;
}
