import {useEffect, useRef, useState, type FormEvent} from 'react';
import type {BulkOperation, BulkSelection, BulkTask} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Loading, Notice} from '../../ui/components';
import {codeOf, useTask} from '../../ui/hooks';
import {Icon, type IconName} from '../../ui/icon';
import {useIssueProjects} from '../issues/api';
import {IssueDialog, More} from '../issues/common';
import {enqueueBulkTask, previewBulkSelection, type BulkPreview, type BulkPreviewItem} from './api';
import {EditParameters, MoveParameters, ParameterFooter, TransitionParameters} from './Operations';
import {ReviewSettings, type BulkReviewLine} from './Review';

const kinds = ['edit','transition','move','delete','archive','watch','unwatch'] as const satisfies BulkOperation['kind'][];
const icons:Record<BulkOperation['kind'],IconName> = {
  edit:'fields',transition:'workflow',move:'arrow',delete:'close',archive:'archive',watch:'bell',unwatch:'logout',
};
type Review = {operation: BulkOperation;items:BulkPreviewItem[];lines:BulkReviewLine[]};
type PreviewResult = {data?:BulkPreview; error?:string};

export default function BulkWizard({selection, close, submitted}: {
  selection:BulkSelection;close:()=>void;submitted:(task:BulkTask)=>void;
}) {
  const {t,number} = useText();
  const {projectVersion} = useSession();
  const [preview,setPreview] = useState<PreviewResult>();
  const [kind,setKind] = useState<BulkOperation['kind']>('edit');
  const [configuring,setConfiguring] = useState(false);
  const [review,setReview] = useState<Review>();
  const [notify,setNotify] = useState(true);
  const [destination,setDestination] = useState('');
  const projects = useIssueProjects(projectVersion,configuring && (kind === 'move' || kind === 'edit'));
  const canSuppress = !!preview?.data?.canSuppress && (!destination ||
    !!projects.items.find(({id}) => id === destination)?.actions.includes('bulk.silent'));
  const sendNotifications = !canSuppress || notify;
  const task = useTask();
  const heading = useRef<HTMLHeadingElement>(null);
  const phase = review ? 'review' : configuring ? 'configure' : 'selectOperation';

  useEffect(() => {
    let active = true;
    void previewBulkSelection(selection).then(
      data => {if (active) setPreview({data});},
      error => {if (active) setPreview({error:codeOf(error)});},
    );
    return () => {active = false;};
  },[selection]);
  useEffect(() => {
    if (configuring) heading.current?.focus();
  },[configuring,phase]);

  const items = preview?.data?.items ?? [];
  function choose(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (items.length) setConfiguring(true);
  }
  function check(operation:BulkOperation, selected = items, lines:BulkReviewLine[] = []) {
    setReview({operation,items:selected,lines});
  }
  const back = () => {
    setConfiguring(false);
    setDestination('');
  };
  const notifications = canSuppress && <label className="bulk-notify">
    <input type="checkbox" checked={notify} onChange={event => setNotify(event.target.checked)} />
    <span>{t('bulk.sendNotifications')}</span>
  </label>;

  return <IssueDialog title={t('bulk.title')} close={() => {if (!task.busy) close();}}>
    <div className="bulk-wizard">
      <div className="bulk-subject">
        <Icon name="checkSquare" />
        <div>
          <strong>{t('bulk.selected',{count:number((review?.items ?? items).length)})}</strong>
          {'tql' in selection && (!review || review.items.length === items.length) && <p>{t('bulk.allSubject')}</p>}
        </div>
      </div>
      <Notice error={preview?.error}/>
      {!preview && <Loading />}
      {preview?.data && !items.length && <p className="muted">{t('bulk.nothingToProcess')}</p>}
      {items.length > 0 && <>
        <h3 ref={heading} tabIndex={-1} className="bulk-stage">{t(`bulk.${phase}`)}</h3>
        {!configuring && <form className="bulk-parameters" onSubmit={choose}>
          <fieldset className="bulk-operations">
            <legend className="sr-only">{t('bulk.selectOperation')}</legend>
            {kinds.map(option => <label key={option} className="bulk-operation">
              <input type="radio" name="bulk-operation" value={option} checked={kind === option}
                onChange={() => setKind(option)} autoFocus={option === kind} />
              <Icon name={icons[option]} />
              <span>{t(`bulk.${option}`)}</span>
            </label>)}
          </fieldset>
          <div className="bulk-footer">
            <button type="button" className="btn" onClick={close}>{t('issues.cancel')}</button>
            <button className="btn primary" type="submit">{t('bulk.next')}</button>
          </div>
        </form>}
        {configuring && <div hidden={!!review}>
          {kind === 'edit' ? <EditParameters items={items} projects={projects.items} change={check} back={back} notify={notifications} /> :
            kind === 'transition' ? <TransitionParameters items={items} change={check} back={back} notify={notifications} /> :
            kind === 'move' ? <MoveParameters items={items} projects={projects.items} setDestination={setDestination}
              moreProjects={projects.hasMore ? <More busy={projects.busy} more={projects.more}/> : null}
              change={check} back={back} notify={notifications} /> :
            <div className="bulk-parameters">
              {(kind === 'archive' || kind === 'delete') && <p className="bulk-warning">
                <Icon name="warning" />
                {t(kind === 'delete' ? 'bulk.destructiveDelete' : 'bulk.destructiveArchive')}
              </p>}
              {notifications}
              <ParameterFooter back={back} next={() => check({kind})}/>
            </div>}
        </div>}
        {review && <form className="bulk-parameters" onSubmit={event => {
          event.preventDefault();
          if (task.busy) return;
          void task.run(async () => submitted(await enqueueBulkTask({
            selection:{issues:review.items.map(({id}) => id)},
            operation:review.operation,notify:sendNotifications,
          })));
        }}>
          <div className="bulk-review-settings">
            <strong><Icon name={icons[kind]} />{t(`bulk.${kind}`)}</strong>
            <span>{t(sendNotifications ? 'bulk.notificationsOn' : 'bulk.notificationsOff')}</span>
          </div>
          <ReviewSettings lines={review.lines} />
          <ul className="bulk-review-issues">
            {review.items.slice(0,5).map(issue => <li key={issue.id}><code>{issue.key}</code><span>{issue.title}</span></li>)}
          </ul>
          {review.items.length > 5 && <p className="muted">{t('bulk.selectedSample',{count:number(review.items.length-5)})}</p>}
          {kind === 'delete' && <p className="bulk-warning"><Icon name="warning" />{t('bulk.destructiveDelete')}</p>}
          <Notice error={task.error}/>
          <div className="bulk-footer">
            <button type="button" className="btn" onClick={() => setReview(undefined)} disabled={task.busy}>{t('bulk.back')}</button>
            <button type="submit" className={kind === 'delete' ? 'btn issue-danger' : 'btn primary'} disabled={task.busy}>{t('bulk.submit')}</button>
          </div>
        </form>}
      </>}
    </div>
  </IssueDialog>;
}
