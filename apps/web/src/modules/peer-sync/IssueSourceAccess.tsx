import type {Issue,Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {issuePath} from '../issues/api';

type State={restricted:boolean;keptOpen:boolean;attachments:{remoteId:string;name:string;sourceUrl?:string|null}[]};

export function IssueSourceAccess({issue,project,version,changed}:{issue:Issue;project?:Project;version:number;changed:()=>void}) {
  const {t}=useText();
  const enabled=!issue.archivedAt && project?.actions.includes('project.update');
  const path=issuePath(issue.key)+'/project-source-access';
  const state=useResource<State>(enabled?path:null,undefined,version);
  const task=useTask();
  const access=state.data;
  if (!access || !access.restricted && !access.keptOpen && !access.attachments.length) return null;
  const apply=(operation:'keep-open'|'open-attachment',body:object)=>void task.run(async()=>{
    await command(path+'/'+operation,'POST',body);
    state.refresh();
    changed();
  });
  return <section className="project-source-access" aria-label={t('peer-sync.sourceAccess')}>
    <h3>{t('peer-sync.sourceAccess')}</h3>
    {access.restricted&&!access.keptOpen&&<p>{t('peer-sync.issueAccessRestricted')}</p>}
    {access.keptOpen&&<p role="status">{t('peer-sync.issueKeptOpen')}</p>}
    {access.restricted&&!access.keptOpen&&<div>
      <button className="btn" type="button" disabled={task.busy} onClick={()=>apply('keep-open',{})}>
        {t('peer-sync.keepIssueOpen')}
      </button>
    </div>}
    {access.attachments.length>0&&<>
      <p>{t('peer-sync.fileAccessUncertain')}</p>
      <ul>{access.attachments.map(file=><li key={file.remoteId}>
        <span>{file.name}</span>
        {file.sourceUrl&&<a href={file.sourceUrl} target="_blank" rel="noreferrer">{t('peer-sync.viewInJira')}</a>}
        <button className="btn" type="button" disabled={task.busy}
          onClick={()=>apply('open-attachment',{remoteId:file.remoteId})}>{t('peer-sync.makeFileVisible')}</button>
      </li>)}</ul>
    </>}
    <Notice error={task.error}/>
  </section>;
}
