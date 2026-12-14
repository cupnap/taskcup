import type { DevopsReleaseReadiness, Project } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { useBoardResource } from '../boards/api';
import { useDevopsRevision } from './Records';

function Readiness({projectId,versionId,releaseRevision}: {projectId:string;versionId:string;releaseRevision:number}) {
  const {t,date,number} = useText();
  const {version} = useDevopsRevision(projectId);
  const readiness = useBoardResource<DevopsReleaseReadiness>('/projects/'+projectId+'/devops/releases/'+encodeURIComponent(versionId),
    version+releaseRevision);
  const row = readiness.data;
  const ready = !!row?.visibleIssues && row.undeliveredIssues===0;
  if (readiness.error==='FORBIDDEN' || readiness.error==='NOT_FOUND') return null;
  return <section className="release-panel devops-readiness">
    <h2>{t('devops.readiness')}</h2>
    <p className="muted">{t('devops.readinessHint')}</p>
    <Notice error={readiness.error}/>
    {!row && !readiness.error && <Loading/>}
    {row && <div>
      <Badge variant={ready?'live':'neutral'} text={row.visibleIssues===0 ? t('devops.readinessEmpty') :
        ready ? t('devops.readinessComplete') : t('devops.readinessPending',{deployed:number(row.deployedIssues),total:number(row.visibleIssues)})}/>
    </div>}
    {row?.latestDeploymentAt && <p><span>{t('devops.readinessLatest')}</span>{' '}
      <time dateTime={row.latestDeploymentAt}>{date(row.latestDeploymentAt)}</time></p>}
  </section>;
}

export function ReleaseReadiness({project,versionId,revision}: {project:Project;versionId:string;revision:number}) {
  return (project.readActions ?? project.actions).includes('vcs.view')
    ? <Readiness projectId={project.id} versionId={versionId} releaseRevision={revision}/> : null;
}
