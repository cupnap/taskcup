import {useState} from 'react';
import {Link} from 'react-router-dom';
import {retroscanCancelSchema,retroscanInputSchema,type Project,type Retroscan} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Field,Loading,Notice,Title} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {detectionPath,DetectionSettingsLink} from './Alerts';

export const retroscansPath = detectionPath+'/retroscans';
const active = (job:Retroscan) => job.state==='queued' || job.state==='running';
const refreshing = {polling:{interval:3000}};

export function Retroscans() {
  const {t,date,number} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('security-detect.view');
  const editable = user?.actions?.includes('security-detect.manage');
  const [version,refresh] = useState(0);
  const [scope,setScope] = useState('');
  const jobs = usePages<Retroscan>(allowed ? retroscansPath : null,version,refreshing);
  const projects = usePages<Project>(allowed ? '/projects' : null);
  const task = useTask();
  return <div className="detect-page">
    <Title title={t('security-detect.retroscans')}><DetectionSettingsLink/></Title>
    {!allowed ? <Notice error="FORBIDDEN"/> : <>
      <p className="muted detect-help">{t('security-detect.retroscanHelp')}</p>
      {editable && <form className="panel detect-retroscan-form" onSubmit={event=>{
        event.preventDefault();
        void task.run(async()=>{
          await send(retroscansPath,'POST',retroscanInputSchema,{projectId:scope || null});
          refresh(value=>value+1);
        },'security-detect.retroscanStarted');
      }}>
        <Field label={t('security-detect.retroscanScope')}><select value={scope} onChange={event=>{setScope(event.target.value);task.clear();}}>
          <option value="">{t('security-detect.retroscanSite')}</option>
          {projects.items.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
        </select></Field>
        <div className="button-row">
          <button className="btn primary" disabled={task.busy}><Icon name="search"/>{t('security-detect.startRetroscan')}</button>
          {projects.hasMore && <button className="text-btn" type="button" onClick={projects.more} disabled={projects.busy}>
            {t('security-detect.moreProjects')}</button>}
        </div>
        {task.error==='RETROSCAN_RUNNING' ? <p className="notice error" role="alert">{t('security-detect.retroscanRunning')}</p> :
          <Notice error={task.error} success={task.success}/>}
      </form>}
      <Notice error={jobs.error}/>
      {!jobs.loaded && !jobs.error && <Loading/>}
      {jobs.loaded && !jobs.items.length && <EmptyState icon="search" title={t('security-detect.noRetroscans')}
        hint={t('security-detect.noRetroscansHelp')}/>}
      {jobs.items.length>0 && <div className="table-panel detect-table"><table>
        <thead><tr><th scope="col">{t('security-detect.retroscanScope')}</th><th scope="col">{t('security-detect.status')}</th>
          <th scope="col">{t('security-detect.retroscanProgress')}</th><th scope="col">{t('security-detect.findings')}</th>
          <th scope="col">{t('security-detect.retroscanUnscanned')}</th>
          <th scope="col">{t('security-detect.retroscanStartedAt')}</th>{editable && <th scope="col"><span className="sr-only">{t('security-detect.ruleActions')}</span></th>}</tr></thead>
        <tbody>{jobs.items.map(job=><tr key={job.id}>
          <td>{job.projectId ? job.projectName ?? t('security-detect.retroscanProject') : t('security-detect.retroscanSite')}</td>
          <td data-label={t('security-detect.status')}><Badge variant={active(job) ? 'pending' : job.state==='completed' ? 'live' : ''}
            text={t(`security-detect.retroscanState.${job.state}`)}/></td>
          <td data-label={t('security-detect.retroscanProgress')}><span className="detect-progress">
            <progress max={Math.max(job.total,1)} value={Math.min(job.processed,job.total)} aria-label={t('security-detect.retroscanProgress')}/>
            <small>{t('security-detect.retroscanCount',{processed:number(job.processed),total:number(job.total)})}</small>
          </span></td>
          <td data-label={t('security-detect.findings')}>{job.findings>0 ? <Link to={detectionPath+'?kind=dlp'}>{number(job.findings)}</Link> : number(0)}</td>
          <td data-label={t('security-detect.retroscanUnscanned')}>{number(job.unscanned)}</td>
          <td data-label={t('security-detect.retroscanStartedAt')}><time dateTime={job.createdAt}>{date(job.createdAt)}</time></td>
          {editable && <td className="detect-row-actions">{active(job) && <button className="text-btn danger" type="button" disabled={task.busy}
            onClick={()=>void task.run(async()=>{
              await send(retroscansPath+'/'+job.id,'PATCH',retroscanCancelSchema,{version:job.version,state:'cancelled'});
              refresh(value=>value+1);
            })}>{t('security-detect.cancelRetroscan')}</button>}</td>}
        </tr>)}</tbody>
      </table></div>}
      {jobs.hasMore && <button className="btn more" onClick={jobs.more} disabled={jobs.busy}>{t('workspace.more')}</button>}
    </>}
  </div>;
}
