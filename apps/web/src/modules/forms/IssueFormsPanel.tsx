import {useId,useRef,useState} from 'react';
import {
  issueFormAttachSchema,issueFormCopySchema,issueFormWriteSchema,issueKeySchema,visibleFormFields,
  type FormAnswers,type FormStatus,type Issue,type IssueForm,type IssueFormWrite,
} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Badge,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {useLiveIssuePages} from '../issues/api';
import {More} from '../issues/common';
import {AnswerFields,ResponseDetails,showAnswerErrors} from './AnswerFields';
import {formFilePayload,type FormFiles} from './form-files';
import {issueFormsPath} from './paths';
import {isFormReferenceKind} from './ReferenceOptions';

type PanelAction = {mode:'attach'|'copy'}|{mode:'response'|'remove';form:IssueForm};

export function IssueFormsPanel({issue,refreshIssue}:{issue:Issue;refreshIssue:()=>void}) {
  const {t}=useText();
  const title=useId();
  const path=issueFormsPath(issue.key);
  const [version,bump]=useState(0);
  const [opened,setOpened]=useState<PanelAction>();
  const [notice,setNotice]=useState<MessageKey>();
  const attach=useRef<HTMLButtonElement>(null);
  const canRead=issue.actions.includes('forms.read');
  const canEdit=!issue.archived&&!issue.archivedAt&&issue.actions.includes('forms.edit')&&issue.actions.includes('issue.edit');
  const canManage=issue.actions.includes('forms.manage');
  const canAttach=issue.actions.includes('issue.attach');
  const list=useLiveIssuePages<IssueForm>(canRead?path:'',version);
  const refresh=()=>bump(value=>value+1);
  useProjectEvents(canRead?issue.projectId:undefined,event=>{
    if ('issueId' in event.payload && event.payload.issueId===issue.id &&
        (event.type.startsWith('forms.')||event.type==='issue.updated')) refresh();
  },refresh);

  function finish(message:MessageKey) {
    setOpened(undefined);
    setNotice(message);
    refresh();
    refreshIssue();
    window.requestAnimationFrame(()=>attach.current?.isConnected&&attach.current.focus({preventScroll:true}));
  }

  if (!canRead) return null;
  return <section className="forms-issue forms-stack" aria-labelledby={title}>
    <header className="forms-section-header">
      <h2 id={title}>{t('forms.issueTitle')}</h2>
      {canEdit&&<div className="forms-actions">
        <button type="button" ref={attach} className="btn" onClick={()=>setOpened({mode:'attach'})}>
          <Icon name="plus"/>{t('forms.attach')}
        </button>
        <button type="button" className="btn" onClick={()=>setOpened({mode:'copy'})}>
          <Icon name="copy"/>{t('forms.copy')}
        </button>
      </div>}
    </header>
    <Notice error={list.error} success={notice}/>
    {!list.loaded&&!list.error&&<Loading/>}
    {list.loaded&&!list.items.length&&<p className="muted">{t('forms.issueEmpty')}</p>}
    {!!list.items.length&&<ul className="forms-records">
      {list.items.map(form=><ResponseRow key={form.id} form={form} path={path} canEdit={canEdit} canManage={canManage}
        open={()=>setOpened({mode:'response',form})} remove={()=>setOpened({mode:'remove',form})} changed={refresh}/>)}
    </ul>}
    {list.hasMore&&<More more={list.more} busy={list.busy}/>}
    {opened?.mode==='attach'&&canEdit&&<AttachForm path={path} close={()=>setOpened(undefined)} saved={()=>finish('forms.attachedNotice')}/>}
    {opened?.mode==='copy'&&canEdit&&<CopyForm path={path} close={()=>setOpened(undefined)} saved={()=>finish('forms.copiedNotice')}/>}
    {opened?.mode==='response'&&<ResponseEditor key={opened.form.id} form={opened.form} path={path} canEdit={canEdit} issueKey={issue.key}
      canAttach={canAttach} close={()=>setOpened(undefined)} save={finish}/>}
    {opened?.mode==='remove'&&canEdit&&<RemoveResponse form={opened.form} path={path} close={()=>setOpened(undefined)}
      removed={()=>finish('forms.removedResponse')}/>}
  </section>;
}

function ResponseRow({form,path,canEdit,canManage,open,remove,changed}:{
  form:IssueForm;path:string;canEdit:boolean;canManage:boolean;open:()=>void;remove:()=>void;changed:()=>void;
}) {
  const {t,date}=useText();
  const task=useTask();
  const view=useRef<HTMLButtonElement>(null);
  function changeStatus(status:FormStatus) {
    void task.run(async()=>{
      await send(path+'/'+form.id,'PATCH',issueFormWriteSchema,{version:form.version,status});
      changed();
      view.current?.focus({preventScroll:true});
    });
  }
  return <li className="forms-record">
    <div className="forms-record-main">
      <span className="forms-record-icon"><Icon name="template"/></span>
      <div>
        <h3>{form.name}</h3>
        <div className="forms-badges">
          <Badge text={t(`forms.status.${form.status}`)} variant={form.status==='open'?'live':''}/>
          <time className="muted" dateTime={form.updatedAt}>{date(form.updatedAt)}</time>
        </div>
        {form.submitter&&<p className="muted">{t('forms.submitterName',{name:form.submitter.name})}</p>}
      </div>
    </div>
    <div className="forms-record-controls">
      <div className="forms-actions">
        <button type="button" className="btn" ref={view} onClick={open}>{t(canEdit&&form.status==='open'?'forms.fill':'forms.view')}</button>
        {canEdit&&form.status!=='open'&&(form.status!=='locked'||canManage)&&
          <button type="button" className="btn" disabled={task.busy} onClick={()=>changeStatus('open')}>{t('forms.reopen')}</button>}
        {canEdit&&canManage&&form.status==='submitted'&&
          <button type="button" className="btn" disabled={task.busy} onClick={()=>changeStatus('locked')}>{t('forms.lock')}</button>}
        {canEdit&&(form.status!=='locked'||canManage)&&<button type="button" className="icon-btn forms-danger"
          title={t('forms.removeResponse')} aria-label={t('forms.removeResponse')} disabled={task.busy} onClick={remove}>
          <Icon name="close"/>
        </button>}
      </div>
      <Notice error={task.error}/>
    </div>
  </li>;
}

function RemoveResponse({form,path,close,removed}:{form:IssueForm;path:string;close:()=>void;removed:()=>void}) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('forms.removeResponseTitle',{name:form.name})} close={close} busy={task.busy}>
    <div className="forms-stack">
      <p>{t('forms.removeResponseHint')}</p>
      <Notice error={task.error}/>
      <div className="forms-actions forms-footer">
        <button type="button" className="btn" data-initial-focus onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="button" className="btn forms-danger" disabled={task.busy} onClick={()=>void task.run(async()=>{
          await command(path+'/'+form.id+'?'+new URLSearchParams({version:String(form.version)}),'DELETE');
          removed();
        })}>{t('forms.removeResponse')}</button>
      </div>
    </div>
  </Dialog>;
}

type TemplateChoice = {id:string;name:string;version:number};
function AttachForm({path,close,saved}:{path:string;close:()=>void;saved:()=>void}) {
  const {t}=useText();
  const [selected,select]=useState<TemplateChoice>();
  const choices=usePages<TemplateChoice>(path+'/templates');
  const task=useTask();
  return <Dialog title={t('forms.attach')} busy={task.busy} close={close}>
    <form className="forms-stack" onSubmit={event=>{
      event.preventDefault();
      if (!selected||task.busy) return;
      void task.run(async()=>{
        await send(path,'POST',issueFormAttachSchema,{templateId:selected.id,version:selected.version});
        saved();
      });
    }}>
      {!choices.loaded&&!choices.error&&<Loading/>}
      {choices.loaded&&!choices.items.length&&<p className="muted">{t('forms.noTemplates')}</p>}
      {!!choices.items.length&&<Field label={t('forms.template')}>
        <select required value={selected?.id??''} disabled={task.busy} data-initial-focus onChange={event=>
          select(choices.items.find(item=>item.id===event.currentTarget.value))}>
          <option value="">{t('forms.choose')}</option>
          {choices.items.map(choice=><option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
      </Field>}
      {choices.hasMore&&<More more={choices.more} busy={choices.busy}/>}
      <Notice error={task.error??choices.error}/>
      <div className="forms-actions forms-footer">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={!selected||task.busy}>{t('forms.attachConfirm')}</button>
      </div>
    </form>
  </Dialog>;
}

function CopyForm({path,close,saved}:{path:string;close:()=>void;saved:()=>void}) {
  const {t,date}=useText();
  const [key,setKey]=useState('');
  const [source,setSource]=useState<string>();
  const [searchVersion,bump]=useState(0);
  const [selected,select]=useState<IssueForm>();
  const [invalid,setInvalid]=useState(false);
  const forms=usePages<IssueForm>(source?issueFormsPath(source):null,searchVersion);
  const labels=forms.items.map(form=>[form.name,t(`forms.status.${form.status}`)].join(' · '));
  const duplicateLabels=labels.length!==new Set(labels).size;
  const task=useTask();
  function load() {
    const parsed=issueKeySchema.safeParse(key.trim());
    if (!parsed.success) { setInvalid(true); return; }
    setSource(parsed.data);
    select(undefined);
    bump(value=>value+1);
  }
  return <Dialog title={t('forms.copyFrom')} busy={task.busy} close={close}>
    <div className="forms-stack">
      <form className="forms-copy-lookup" onSubmit={event=>{event.preventDefault();load();}}>
        <Input label={t('forms.sourceIssue')} hint="forms.sourceHint" value={key} data-initial-focus required maxLength={266} spellCheck={false}
          onChange={event=>{
            setKey(event.currentTarget.value);
            setInvalid(false);
            setSource(undefined);
            select(undefined);
          }}/>
        <button type="submit" className="btn" disabled={!key.trim()||task.busy}>{t('forms.lookupSource')}</button>
      </form>
      {source&&!forms.loaded&&!forms.error&&<Loading/>}
      {forms.loaded&&!forms.items.length&&<p className="muted">{t('forms.issueEmpty')}</p>}
      {!!forms.items.length&&<Field label={t('forms.sourceForm')} hintText={selected&&date(selected.updatedAt)}>
        <select value={selected?.id??''} disabled={task.busy} onChange={event=>select(forms.items.find(form=>form.id===event.currentTarget.value))}>
          <option value="">{t('forms.choose')}</option>
          {forms.items.map((form,index)=><option value={form.id} key={form.id}>
            {duplicateLabels?[labels[index],date(form.updatedAt)].join(' · '):labels[index]}
          </option>)}
        </select>
      </Field>}
      {forms.hasMore&&<More busy={forms.busy} more={forms.more}/>}
      <Notice error={task.error??forms.error??(invalid?'INVALID_INPUT':undefined)}/>
      <div className="forms-actions forms-footer">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="button" className="btn primary" disabled={task.busy||!selected||!source} onClick={()=>{
          if (!selected||!source) return;
          void task.run(async()=>{
            await send(path+'/copy','POST',issueFormCopySchema,{sourceFormId:selected.id,sourceIssueKey:source,version:selected.version});
            saved();
          });
        }}>{t('forms.copy')}</button>
      </div>
    </div>
  </Dialog>;
}

function ResponseEditor({form,path,canEdit,canAttach,issueKey,close,save}:{
  form:IssueForm;path:string;canEdit:boolean;canAttach:boolean;issueKey:string;close:()=>void;save:(message:MessageKey)=>void;
}) {
  const {t,locale}=useText();
  const [draft,setDraft]=useState<FormAnswers>({});
  const [files,setFiles]=useState<FormFiles>({});
  const [validation,setValidation]=useState<string>();
  const task=useTask();
  const editable=canEdit&&form.status==='open';
  const answers={...form.answers,...draft};
  const update=(status:'open'|'submitted')=>{
    // The server can validate untouched references whose saved values are outside this viewer's scope.
    const fields=form.fields.map(field=>!Object.hasOwn(draft,field.id) &&
      (isFormReferenceKind(field.kind) || field.mapping==='affectedServices') ? {...field,required:false} : field);
    const error=showAnswerErrors(fields,answers,status==='submitted',files);
    setValidation(error?.label);
    if (error||task.busy) return;
    void task.run(async()=>{
      const submitted={...draft};
      for (const field of visibleFormFields(form.fields,answers)) {
        const existing=answers[field.id];
        if (field.kind==='attachment'&&files[field.id]?.length&&existing!==undefined) submitted[field.id]=existing;
      }
      const body:IssueFormWrite={version:form.version,answers:submitted,status,issueVersion:form.issueVersion};
      const response=path+'/'+form.id;
      const payload=formFilePayload(form.fields,answers,files,()=>issueFormWriteSchema.parse(body));
      if (payload) await command(response+'/with-files','PATCH',payload);
      else await send(response,'PATCH',issueFormWriteSchema,body);
      save(status==='submitted'?'forms.submitted':'workspace.saved');
    });
  };
  const exports=<div className="forms-actions" role="group" aria-label={t('forms.downloadResponses')}>
    <a className="btn" href={'/api'+path+'/'+form.id+'/export/pdf?language='+locale} download>{t('forms.downloadPdf')}</a>
    <a className="btn" href={'/api'+path+'/'+form.id+'/export/xlsx?language='+locale} download>{t('forms.downloadXlsx')}</a>
  </div>;
  return <Dialog title={form.name} close={close} busy={task.busy}>
    {!editable?<div className="forms-stack">
      {form.description&&<p className="forms-description muted">{form.description}</p>}
      <ResponseDetails fields={form.fields} answers={form.answers} attachments={form.attachments} issueKey={issueKey}/>
      {form.submitterEmail&&<div><strong>{t('forms.responseEmail')}</strong><p>{form.submitterEmail}</p></div>}
      {exports}
    </div>:<form className="forms-stack" onSubmit={event=>{
      event.preventDefault();
      const trigger=(event.nativeEvent as SubmitEvent).submitter;
      update(trigger instanceof HTMLButtonElement&&trigger.value==='draft'?'open':'submitted');
    }}>
      {form.description&&<p className="forms-description muted">{form.description}</p>}
      <fieldset className="forms-stack forms-fieldset" disabled={task.busy}>
        <AnswerFields fields={form.fields} answers={answers} validateRequired={false} files={files}
          attachments={form.attachments} issueKey={issueKey} changeFiles={canAttach?((id,value)=>{
            setFiles(previous=>({...previous,[id]:value}));
            setValidation(undefined);
          }):undefined} change={(id,value)=>{
          setDraft(previous=>({...previous,[id]:value}));
          setValidation(undefined);
        }}/>
      </fieldset>
      {validation&&<p role="alert" className="notice error">{t('forms.checkAnswer',{name:validation})}</p>}
      <Notice error={task.error}/>
      {exports}
      <div className="forms-actions forms-footer">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('forms.submit')}</button>
        <button type="submit" value="draft" className="btn" disabled={task.busy}>{t('forms.saveDraft')}</button>
      </div>
    </form>}
  </Dialog>;
}
