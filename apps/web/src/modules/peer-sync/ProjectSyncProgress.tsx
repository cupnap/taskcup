import {useId,useState} from 'react';
import {Link} from 'react-router-dom';
import {projectSyncControl,projectSyncPending,supportsPeerPairs,supportsProjectWriteback,type PeerSite,type Project,type ProjectSyncPending,
  type ProjectSyncReportPage,type ProjectSyncStatus} from '@taskcup/shared';
import {getFile,RequestError,send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {Badge,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {siteForm} from './site-providers';

type Pass=NonNullable<ProjectSyncStatus['pass']>;
const problemLabels=new Map<string,MessageKey>([
  ['restricted-attachment','peer-sync.restrictedAttachment'],['external-attachment','peer-sync.externalAttachment'],['restricted','peer-sync.restrictedIssue'],['restricted-comment','peer-sync.restrictedComment'],
  ['restricted-worklog','peer-sync.restrictedTime'],['negative-worklog','peer-sync.negativeWorklog'],['unavailable','peer-sync.missingSource'],
  ['conflict','peer-sync.localEdit'],['unmapped','peer-sync.unmappedValue'],['unknown-node','peer-sync.unknownNode'],['unknown-value','peer-sync.unknownSourceValue'],['other-assignees','peer-sync.otherAssignees'],['sprint-level','peer-sync.sprintLevel'],['unread-field','peer-sync.unreadField'],['closed-field','peer-sync.closedField'],['unread-source','peer-sync.unreadSource'],['unlinked-project','peer-sync.unlinkedProject'],['unsupported-field','peer-sync.pluginField'],
  ['external-parent','peer-sync.externalParent'],['missing-parent','peer-sync.missingParent'],['missing-priority','peer-sync.missingPriority'],['private-field','peer-sync.privateField'],['replaced-edit','peer-sync.replacedEdit'],['unverified-field','peer-sync.unverifiedField'],['unlisted-field','peer-sync.unlistedField'],['kept-field','peer-sync.keptField'],['kept-locally','peer-sync.keptLocally'],['partial-list','peer-sync.partialList'],['held-edit','peer-sync.heldEdit'],['unsupported-link','peer-sync.unsupportedLink'],
  ['unsafe-link','peer-sync.unsafeLink'],['web-link','peer-sync.lostWebLink'],['link-delay','peer-sync.linkDelay'],['link-cycle','peer-sync.linkCycle'],['invalid-document','peer-sync.invalidDocument'],
  ['unmapped-mention','peer-sync.unmappedMention'],['document-limit','issues.editor.markupInvalid'],['incomplete-search','peer-sync.incompleteSearch'],['unknown-access','peer-sync.unknownAccess'],
  ['attachment-size','peer-sync.oversized'],['key-conflict','peer-sync.keyConflict'],['failed','import.failedRows'],
  ['invalid-record','peer-sync.invalidRecord'],['retry','peer-sync.retryRecord'],['unconfirmed-absence','peer-sync.unconfirmedAbsence'],['details-refused','peer-sync.refusedDetails'],
  ['pending-at-disconnect','peer-sync.pendingAtDisconnect'],
  ['invalid-response','peer-sync.invalidSourceResponse'],['invalid-cursor','peer-sync.invalidSourceResponse'],
  ['authorization','peer-sync.authorization.required'],['link-attachment','peer-sync.linkAttachment'],['secret-link','peer-sync.secretLink'],
  ['label-limit','peer-sync.labelLimit'],['nested-subtask','peer-sync.nestedSubtask'],['parent-loop','peer-sync.parentLoop'],['worklog-notes','peer-sync.worklogNotes'],['preview-limit','peer-sync.previewLimit'],
  ['incompatible-field','peer-sync.incompatibleField'],
  ['write-denied','peer-sync.writeDenied'],['writeback-failed','peer-sync.writebackFailed'],
]);

const overlongDescription=/^description:too-long:(\d+):(\d+)$/u;

function WriteCauses({codes}:{codes:string[]}) {
  const {t,number}=useText();
  const other=codes.filter(code=>!overlongDescription.test(code));
  return <>
    {codes.map(code=>overlongDescription.exec(code)).map(match=>match&&<span key={match[0]}>
      {t('peer-sync.descriptionTooLong',{length:number(Number(match[1])),limit:number(Number(match[2]))})}</span>)}
    {other.length>0&&<code className="project-sync-warning-codes">{other.join(', ')}</code>}
  </>;
}

export function ProjectSyncReport({problems}:{problems:Pass['problems']}) {
  const {t,number}=useText();
  if (!problems.length) return null;
  return <section className="project-sync-report">
    <h3>{t('import.problems')}</h3>
    <ul>{problems.map(problem=><li key={problem.reason}>
      <span>{t(problemLabels.get(problem.reason)??'peer-sync.otherProblem')}</span><strong>{number(problem.count)}</strong>
    </li>)}</ul>
  </section>;
}

// The interval in its largest whole unit, rounded up.
function interval(seconds:number,locale:string) {
  const [size,unit]=seconds<120?[1,'second']:seconds<120*60?[60,'minute']:seconds<48*3600?[3600,'hour']:[86_400,'day'];
  return new Intl.NumberFormat(locale,{style:'unit',unit:String(unit),unitDisplay:'long'}).format(Math.ceil(seconds/Number(size)));
}

function RefreshPace({refresh}:{refresh:NonNullable<Pass['refresh']>}) {
  const {t,date,locale}=useText();
  return <>
    {refresh.pausedUntil&&<p role="status">{t('peer-sync.dailyLimitPause',{time:date(refresh.pausedUntil)})}</p>}
    {refresh.everySeconds!==undefined&&<p className="muted">{t('peer-sync.refreshEvery',{interval:interval(refresh.everySeconds,locale)})}</p>}
  </>;
}

type ProgressProps={pass:Pass;path:string;remoteProject:string;changed:(value:ProjectSyncStatus)=>void;provider?:PeerSite['provider']};

export function ProjectSyncProgress(props:ProgressProps|{starting:true}) {
  const {t}=useText();
  if ('starting' in props) return <div className="project-sync-content" role="status">
    <span>{t('peer-sync.startingImport')}</span>
    <progress aria-label={t('peer-sync.startingImport')}/>
  </div>;
  return <ActiveProgress {...props}/>;
}

function ActiveProgress({pass,path,remoteProject,changed,provider}:ProgressProps) {
  const {t,number,date}=useText();
  const task=useTask();
  const [confirming,setConfirming]=useState(false);
  const [pending,setPending]=useState<ProjectSyncPending>();
  const destination=useResource<Project>(pending?'/projects/'+pass.projectId:null);
  const stateLabels={paused:'workflow.transfer.failed',authorization:'peer-sync.authorization.required',
    disconnected:'oauth.peer.disconnected',failed:'import.state.failed'} as const;
  const running=pass.state==='running';
  const state=pass.state==='running'?(pass.phase==='changes'?'peer-sync.tracking':'issue-config.migration.running'):stateLabels[pass.state];
  const outbound=pass.direction==='both';
  const writeBack=!provider || supportsProjectWriteback(provider);
  // Pair synchronization needs its own setup in the destination; other sources write through the connection itself.
  const pairs=!provider || supportsPeerPairs(provider);
  const writebackHint=provider && provider!=='taskcup'?siteForm(provider).writebackHint:undefined;
  function control(operation:'pause'|'resume'|'disconnect'|'force-disconnect'|'enable-writeback'|'disable-writeback') {
    void task.run(async()=>{
      try {
        changed(await send<ProjectSyncStatus>(path+'/control','POST',projectSyncControl,{remoteProject,operation}));
      } catch(error) {
        if (error instanceof RequestError && error.code==='PROJECT_CUTOVER_PENDING') {
          const counts=projectSyncPending.safeParse(error.details);
          if (counts.success) setPending(counts.data);
        }
        throw error;
      }
      setPending(undefined);
      setConfirming(false);
    });
  }
  return <div className="project-sync-content">
    <div className="button-row" role="status"><Badge text={t(state)}/>
      <span>{t('peer-sync.processedIssues',{count:number(pass.processed)})}</span>
      {!!pass.recoveryRemaining&&<span>{t('peer-sync.recoveryRemaining',{count:number(pass.recoveryRemaining)})}</span>}
    </div>
    <Link to={'/projects/'+pass.projectId}>{t('projects.openProject')}</Link>
    {pass.state==='disconnected'?<p>{t('peer-sync.disconnectedInfo')}</p>:!outbound&&<p>{t('peer-sync.inboundRule')}</p>}
    {running&&pass.refresh&&<RefreshPace refresh={pass.refresh}/>}
    {pass.sourceRetryAt&&<p role="status"><time dateTime={pass.sourceRetryAt}>
      {t('peer-sync.sourcePause',{date:date(pass.sourceRetryAt)})}
    </time></p>}
    <ProjectSyncReport problems={pass.problems}/>
    {pass.problems.length>0&&<ProjectSyncReportDetails path={path} remoteProject={remoteProject}/>}
    <Notice error={task.error}/>
    {pending&&pass.state!=='disconnected'&&<div role="status">
      <PendingWork counts={pending}/>
      {destination.data?.actions.includes('project.update')&&
        <button className="btn" type="button" disabled={task.busy} onClick={()=>control('force-disconnect')}>{t('peer-sync.forceDisconnect')}</button>}
    </div>}
    <div className="button-row">
      <button className="btn" type="button" disabled={task.busy} onClick={()=>control(running?'pause':'resume')}>
        {t(running?'peer-sync.pausePass':pass.state==='disconnected'?'peer-sync.reconnectPass':'bulk.next')}
      </button>
      {pass.state!=='disconnected'&&<button className="btn" type="button" disabled={task.busy}
        onClick={()=>control('disconnect')}>{t('import.disconnect')}</button>}
    </div>
    {running&&(writeBack||outbound)&&<div className="project-sync-direction">
      {confirming&&!outbound?<>
        <p>{t('peer-sync.bothWarning')}</p>
        {pairs?<Link to={'/projects/'+pass.projectId+'/settings/peer-sites'}>{t('peer-sync.pairSetup')}</Link>:<>
          <p>{t('peer-sync.sourceWriteback')}</p>
          {writebackHint&&<p className="muted">{t(writebackHint)}</p>}
        </>}
        <div className="button-row">
          <button type="button" className="btn" disabled={task.busy} onClick={()=>setConfirming(false)}>{t('issues.cancel')}</button>
          <button type="button" className="btn primary" disabled={task.busy} onClick={()=>control('enable-writeback')}>{t('peer-sync.enableBoth')}</button>
        </div>
      </>:<button className="btn" type="button" disabled={task.busy} onClick={()=>{
        if (outbound) control('disable-writeback');
        else setConfirming(true);
      }}>{t(outbound?'peer-sync.disableBoth':'peer-sync.writeBack')}</button>}
    </div>}
  </div>;
}

export function PendingWork({counts}:{counts:ProjectSyncPending}) {
  const {t,number}=useText();
  return <p>{t('peer-sync.pendingSummary',{relations:number(counts.relations),files:number(counts.files),
    details:number(counts.details),history:number(counts.history)})}</p>;
}

function ProjectSyncReportDetails({path,remoteProject}:{path:string;remoteProject:string}) {
  const {t,number}=useText();
  const id=useId();
  const [open,setOpen]=useState(false);
  const [cursors,setCursors]=useState<string[]>([]);
  const task=useTask();
  const params=new URLSearchParams({remoteProject});
  const csv=path+'/report.csv?'+params;
  if (cursors.length) params.set('cursor',cursors.at(-1)!);
  const report=useResource<ProjectSyncReportPage>(open?path+'/report?'+params:null);
  const download=()=>void task.run(async()=>{
    const {body}=await getFile(csv);
    const url=URL.createObjectURL(body);
    const link=document.createElement('a');
    link.href=url;
    link.download='project-transfer-report.csv';
    link.click();
    window.setTimeout(()=>URL.revokeObjectURL(url),5000);
  });
  const kinds={issue:'workspace.group.issues',attachment:'issues.attachments',comment:'import.entity.comments',
    worklog:'import.entity.worklogs',history:'issues.activity.history'} as const;
  return <div className="project-sync-report-details">
    <button className="btn" type="button" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
      {t('peer-sync.viewProblems')}
    </button>
    <div id={id} hidden={!open}>
      <Notice error={report.error??task.error}/>
      {open&&!report.data&&!report.error&&<Loading/>}
      {report.error&&<button type="button" className="btn" onClick={report.refresh}>{t('peer-sync.reload')}</button>}
      {report.data&&<>
        {report.data.items.length>0?<ul className="project-sync-losses">{report.data.items.map(row=>
          <li key={JSON.stringify([row.kind,row.sourceId,row.issueKey,row.reason])}>
            <strong>{t(row.reason==='conflict' && row.warnings?.length?'peer-sync.matchValues':problemLabels.get(row.reason)??'peer-sync.otherProblem')}</strong>
            {row.kind in kinds&&<span>{t(kinds[row.kind as keyof typeof kinds])}</span>}
            {row.pending?<PendingWork counts={row.pending}/>:<span>{row.sourceId}</span>}
            {row.size!==null&&<span>{t('peer-sync.reportBytes',{size:number(row.size)})}</span>}
            {!problemLabels.has(row.reason)&&<code className="project-sync-warning-codes">{row.reason}</code>}
            {row.sourceValues&&(['title','description','dueDate'] as const).map(field=>row.sourceValues?.[field]!==undefined&&
              <span key={field}>{t('plans.source')} <strong>{t(`issues.field.${field}`)}</strong> <bdi>{row.sourceValues[field]||t('issues.none')}</bdi></span>)}
            {!!row.warnings?.length&&<WriteCauses codes={row.warnings.filter(code=>!Object.hasOwn(row.sourceValues??{},code))}/>}
            {!!row.values?.length&&<span className="project-sync-lost-values">{row.values.join(', ')}</span>}
            {row.issueUrl&&<a href={row.issueUrl} target="_blank" rel="noreferrer">{row.issueKey??t('peer-sync.sourceIssue')}</a>}
          </li>)}</ul>:<p>{t('peer-sync.noProblemDetails')}</p>}
        <div className="button-row">
          {cursors.length>0&&<button className="btn" type="button" onClick={()=>setCursors(cursors.slice(0,-1))}>
            {t('worklog.previousPage')}
          </button>}
          {report.data.next&&<button className="btn" type="button" onClick={()=>setCursors([...cursors,report.data!.next!])}>
            {t('worklog.nextPage')}
          </button>}
          <button className="btn" type="button" disabled={task.busy} onClick={download}>{t('import.downloadReport')}</button>
        </div>
      </>}
    </div>
  </div>;
}
