import {useEffect,useRef,useState} from 'react';
import {formExportRequestSchema,idSchema,type FormExportJob,type FormTemplate,type QuerySavedFilter} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Loading,Notice} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {More} from '../issues/common';
import {formsPath} from './paths';
import './export-style.css';

type Scope='all'|'tql'|'saved';
type TemplateChoice=Pick<FormTemplate,'id'|'name'>;
type Choices={
  items: readonly TemplateChoice[];
  hasMore: boolean;
  busy: boolean;
  more: ()=>void;
};
type ExportDialogProps={
  projectId:string;
  initialTemplateId?:string;
  initialJobId?:string;
  templates:Choices;
  remember:(id:string)=>void;
  close:()=>void;
};

export function useLatestFormExport(projectId:string) {
  const {user}=useSession();
  const key=user&&'taskcup.forms.export.'+user.id+'.'+projectId;
  const [latest,setLatest]=useState<{key:string;id:string}>();
  const remember=(id:string)=>{
    if (!key) return;
    setLatest({key,id});
    try {sessionStorage.setItem(key,id);} catch { /* Keep the job available on this page. */ }
  };
  let stored:string|undefined;
  if (key && latest?.key!==key) {
    try {stored=idSchema.safeParse(sessionStorage.getItem(key)).data;} catch { /* Storage can be disabled. */ }
  }
  return {recent:latest?.key===key?latest?.id:stored,remember};
}

export function ExportResponses({projectId,initialTemplateId,initialJobId,templates,remember,close}:ExportDialogProps) {
  const {t,locale}=useText();
  const [template,setTemplate]=useState(initialTemplateId??'');
  const [scope,setScope]=useState<Scope>('all');
  const [query,setQuery]=useState('');
  const [filter,setFilter]=useState('');
  const [jobId,setJobId]=useState(initialJobId);
  const templatePicker=useRef<HTMLSelectElement>(null);
  const task=useTask();
  const filters=usePages<QuerySavedFilter>(scope==='saved'&&!jobId?'/query/filters':null);
  const path=formsPath(projectId)+'/exports';
  const enabled=scope==='all'||scope==='tql'&&!!query.trim()||scope==='saved'&&!!filter;
  useEffect(()=>{
    if (!jobId) templatePicker.current?.focus();
  },[jobId]);

  return <Dialog title={t('forms.exportResponses')} close={close} busy={task.busy}>
    {jobId
      ? <ExportProgress path={path+'/'+jobId} restart={()=>setJobId(undefined)} close={close}/>
      : <form className="forms-stack" onSubmit={event=>{
        event.preventDefault();
        if (!enabled||task.busy) return;
        void task.run(async()=>{
          const job=await send<FormExportJob>(path,'POST',formExportRequestSchema,{
            language:locale,templateId:template||undefined,
            ...(scope==='tql'&&{tql:query}),...(scope==='saved'&&{filterId:filter}),
          });
          remember(job.id);
          setJobId(job.id);
        });
      }}>
        <p className="muted">{t('forms.exportHint')}</p>
        <Field label={t('forms.template')}>
          <select ref={templatePicker} value={template} onChange={event=>setTemplate(event.currentTarget.value)}
            disabled={task.busy} data-initial-focus>
            <option value="">{t('forms.exportAllTemplates')}</option>
            {templates.items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Field>
        {templates.hasMore&&<button type="button" className="text-btn forms-self-start" disabled={templates.busy||task.busy}
          onClick={templates.more}>{t('forms.exportMoreTemplates')}</button>}
        <Field label={t('forms.exportScope')}>
          <select value={scope} onChange={event=>setScope(event.currentTarget.value as Scope)} disabled={task.busy}>
            <option value="all">{t('forms.exportScopeAll')}</option>
            <option value="tql">{t('forms.exportTql')}</option>
            <option value="saved">{t('forms.exportSavedFilter')}</option>
          </select>
        </Field>
        {scope==='tql'&&<Field label={t('forms.exportTql')} hint="forms.exportTqlHint">
          <textarea rows={3} maxLength={8192} required value={query} onChange={event=>setQuery(event.currentTarget.value)} disabled={task.busy}/>
        </Field>}
        {scope==='saved'&&<>
          <Field label={t('forms.exportSavedFilter')}>
            <select value={filter} onChange={event=>setFilter(event.currentTarget.value)} disabled={task.busy||!filters.items.length} required>
              <option value="">{t('forms.exportChooseFilter')}</option>
              {filters.items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <Notice error={filters.error}/>
          {!filters.loaded&&!filters.error&&<Loading/>}
          {filters.loaded&&!filters.items.length&&<p className="muted">{t('forms.exportNoFilters')}</p>}
          {filters.hasMore&&<More busy={filters.busy||task.busy} more={filters.more}/>}
        </>}
        <Notice error={task.error}/>
        <div className="forms-actions forms-footer">
          <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
          <button type="submit" className="btn primary" disabled={!enabled||task.busy}><Icon name="download"/>{t('forms.exportGenerate')}</button>
        </div>
      </form>}
  </Dialog>;
}

const polling={
  interval:1500,until:(job?:FormExportJob)=>job?.state==='completed'||job?.state==='failed',
};

function ExportProgress({path,restart,close}:{path:string;restart:()=>void;close:()=>void}) {
  const {t}=useText();
  const status=useRef<HTMLParagraphElement>(null);
  const job=useResource<FormExportJob>(path,polling);
  const state=job.data?.state??'queued';
  const available=state==='completed';
  useEffect(()=>{status.current?.focus();},[]);

  return <div className="forms-stack">
    <div className="forms-export-status">
      <span className="forms-record-icon"><Icon name="download"/></span>
      <p ref={status} tabIndex={-1} role="status" data-initial-focus>
        {job.error?t('forms.exportState.failed'):t(`forms.exportState.${state}`)}
      </p>
    </div>
    <Notice error={job.error??job.data?.errorCode??undefined}/>
    <div className="forms-actions forms-footer">
      <button type="button" className="btn" onClick={close}>{t('workspace.close')}</button>
      {(available||state==='failed'||job.error)&&<button type="button" className="btn" onClick={restart}>{t('forms.exportNew')}</button>}
      {available&&<a className="btn primary" href={'/api'+path+'/file'} download><Icon name="download"/>{t('forms.downloadXlsx')}</a>}
    </div>
  </div>;
}
