import {useEffect,useId,useRef,useState} from 'react';
import {directorySyncConflictDecisionSchema,type DirectorySyncConflict,type DirectorySyncConflictDecision} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {sourcePath} from './SourceForm';

export function Conflicts({id,sourceId,runId,close}:{
  id:string;sourceId:string;runId:string;close:()=>void;
}) {
  const {t} = useText();
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(()=>heading.current?.focus(),[]);
  const base = sourcePath+'/'+sourceId;
  const report = usePages<DirectorySyncConflict>(base+'/runs/'+runId+'/conflicts');
  const [decisions,setDecisions] = useState<Record<string,DirectorySyncConflict>>({});
  const task = useTask();
  function resolve(conflict:DirectorySyncConflict,decision:DirectorySyncConflictDecision) {
    if (task.busy || conflict.resolution===decision.resolution) return;
    void task.run(async()=>{
      const result = await send<DirectorySyncConflict>(base+'/conflicts/'+conflict.id,'PUT',directorySyncConflictDecisionSchema,decision);
      setDecisions(previous=>({...previous,[result.id]:result}));
    },'directory-sync.conflictSaved');
  }
  return <section id={id} className="panel directory-sync-panel" aria-labelledby={title}>
    <div className="directory-sync-heading">
      <div className="directory-sync-section">
        <h2 id={title} tabIndex={-1} ref={heading}>{t('directory-sync.conflicts')}</h2>
        <p className="muted">{t('directory-sync.conflictsHelp')}</p>
      </div>
      <button className="icon-btn" type="button" aria-label={t('integrations.close')} onClick={close}><Icon name="close" /></button>
    </div>
    <Notice error={report.error ?? task.error} success={task.success} />
    {!report.loaded && !report.error && <Loading />}
    {report.loaded && !report.items.length && <EmptyState icon="audit" title={t('directory-sync.noConflicts')}
      hint={t('directory-sync.noConflictsHelp')} />}
    {report.items.length>0 && <ul className="directory-sync-records">{report.items.map(item=>{
      const conflict = decisions[item.id] ?? item;
      const candidate = conflict.candidate;
      return <li className="directory-sync-row directory-sync-conflict" key={conflict.id}>
        <div className="directory-sync-name">
          <span className="directory-sync-meta">{t(`directory-sync.conflict.${conflict.kind}`)}</span>
          <strong>{conflict.label}</strong>
          {candidate && <p className="muted">{t('directory-sync.conflictCandidate',{name:candidate.name})}</p>}
          {!candidate && conflict.actionable && <p className="muted">{t('directory-sync.conflictLinkUnavailable')}</p>}
        </div>
        <div className="directory-sync-actions">
          {conflict.resolution && <Badge variant="neutral"
            text={t(conflict.resolution==='link'&&!conflict.actionable?'directory-sync.decision.linkRecorded':`directory-sync.decision.${conflict.resolution}`)} />}
          {conflict.actionable && <>
            {candidate && <button className="btn" type="button" aria-pressed={conflict.resolution==='link'} aria-disabled={task.busy}
              onClick={()=>resolve(conflict,{resolution:'link',candidateId:candidate.id})}>{t('directory-sync.conflictLink')}</button>}
            <button className="btn" type="button" aria-pressed={conflict.resolution==='skip'} aria-disabled={task.busy}
              onClick={()=>resolve(conflict,{resolution:'skip'})}>{t('directory-sync.conflictSkip')}</button>
          </>}
        </div>
      </li>;
    })}</ul>}
    {report.hasMore && <button className="text-btn" type="button" disabled={report.busy} onClick={report.more}>{t('workspace.more')}</button>}
  </section>;
}
