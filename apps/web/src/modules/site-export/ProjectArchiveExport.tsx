import { useEffect, useRef, useState } from 'react';
import type { SiteProjectArchive } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { downloadProjectArchive } from './project-download';

export function ProjectArchiveExport({path}:{path:string}) {
  const {t} = useText();
  const task = useTask();
  const {data} = useResource<{closedFields?:string[]}>(path+'/configuration-state');
  const [mode,setMode] = useState<SiteProjectArchive['mode']>('project');
  const controller = useRef<AbortController|null>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const project = useRef<HTMLButtonElement>(null);
  const configuration = useRef<HTMLButtonElement>(null);
  useEffect(()=>()=>controller.current?.abort(),[path]);
  useEffect(()=>{ if (task.error) retry.current?.focus(); },[task.error]);

  function start(nextMode:SiteProjectArchive['mode']) {
    if (controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setMode(nextMode);
    (nextMode==='project' ? project : configuration).current?.focus();
    void task.run(()=>downloadProjectArchive(path,nextMode,active.signal),'site-export.exportCheckDownloads').finally(()=>{
      controller.current = null;
    });
  }

  return <section className="panel site-export-panel" aria-labelledby="project-export">
    <h3 id="project-export">{t('site-export.projectExport')}</h3>
    <p className="muted">{t('site-export.projectExportHelp')}</p>
    {data?.closedFields && <p className="notice">{t('customfields.closedInCopy',{fields:data.closedFields.join(', ')})}</p>}
    <div className="button-row">
      <button ref={project} type="button" className="btn" aria-disabled={task.busy} onClick={()=>start('project')}>
        <Icon name="download"/>{t('site-export.exportProject')}
      </button>
      <button ref={configuration} type="button" className="btn" aria-disabled={task.busy} onClick={()=>start('configuration')}>
        <Icon name="download"/>{t('site-export.exportConfiguration')}
      </button>
    </div>
    {task.busy && <p className="muted" role="status">{t('site-export.exportDownloading')}</p>}
    {task.success && <p className="muted" role="status">{t(task.success)}</p>}
    <Notice error={task.error}/>
    {task.error && <div className="button-row">
      <button ref={retry} type="button" className="btn" onClick={()=>start(mode)}>{t('site-export.exportRetry')}</button>
    </div>}
  </section>;
}
