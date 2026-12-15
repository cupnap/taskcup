import {Navigate,useOutletContext} from 'react-router-dom';
import {useState} from 'react';
import {automationRuleBundleSchema,type automationTemplateSchema,type AutomationInput,type AutomationRule} from '@taskcup/shared';
import {command,get,RequestError} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Loading,Notice} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {useDemoMode} from '../demo/Demo';
import type {ProjectContext} from '../projects/Detail';
import {IssueDialog} from '../issues/common';
import {useWords,type Key} from './controls';

type RuleBundle=ReturnType<typeof automationRuleBundleSchema.parse>;

const templateLabels={
  'comment-on-create':{name:'templateOnCreate',hint:'templateOnCreateHint',body:'templateOnCreateBody'},
  'manual-note':{name:'templateManual',hint:'templateManualHint'},
  'scheduled-follow-up':{name:'templateScheduled',hint:'templateScheduledHint',body:'templateScheduledBody'},
} satisfies Record<string,{name:Key;hint:Key;body?:Key}>;
type Template=ReturnType<typeof automationTemplateSchema.parse>;

export function AutomationExamples() {
  const {base} = useOutletContext<ProjectContext>();
  const demo = useDemoMode();
  const w = useWords();
  if (!demo) return <Navigate to={base} replace />;
  return <section className="automation-page">
    <header className="automation-heading"><h2>{w('title')}</h2></header>
    <Templates path={base+'/automation/examples'}/>
  </section>;
}

export function Templates({path,choose}:{path:string;choose?:(input:AutomationInput)=>void}) {
  const w=useWords();
  const templates=useResource<Template[]>(path);
  return <div className="automation-templates">
    <Notice error={templates.error}/>{!templates.data&&!templates.error&&<Loading/>}
    {templates.data?.length===0&&<EmptyState icon="template" title={w('templateEmpty')} hint={w('templateEmptyHint')}/>}
    {templates.data?.map(({id,rule})=>{
      const labels=templateLabels[id];
      const step=rule.steps[0];
      const name=labels?w(labels.name):rule.name;
      function useTemplate() {
        const body=labels&&'body' in labels?w(labels.body):null;
        const steps=body&&step?.kind==='comment'?[{...step,body},...rule.steps.slice(1)]:rule.steps;
        const trigger=rule.trigger.kind==='manual'&&id==='manual-note'
          ?{...rule.trigger,inputs:rule.trigger.inputs.map(input=>({...input,label:w('templateNote')}))}
          :rule.trigger;
        choose?.({...rule,name,steps,trigger,enabled:true});
      }
      return <article key={id} className="automation-template">
        <div className="automation-rule-icon"><Icon name="template"/></div>
        <h3>{name}</h3>
        {labels&&<p>{w(labels.hint)}</p>}
        {choose ? <button className="btn" type="button" onClick={useTemplate}>{w('useTemplate')}</button> : <Badge text={w('disabled')}/>}
      </article>;
    })}
  </div>;
}

export async function exportRule(base:string,ruleId:string) {
  const data=await get<RuleBundle>(base+'/rules/'+ruleId+'/export');
  const href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)+'\n'],{type:'application/json'}));
  const link=document.createElement('a');
  link.href=href;
  link.download='taskcup-rules.json';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(href),0);
}

export function ImportRules({base,close,done}:{base:string;close:()=>void;done:(count:number)=>void}) {
  const w=useWords();
  const {number}=useText();
  const [file,setFile]=useState<File>();
  const [bundle,setBundle]=useState<RuleBundle>();
  const task=useTask();
  function readFile(files:File[]) {
    const selected=files[0];
    setBundle(undefined);
    setFile(selected);
    task.clear();
    if(!selected)return;
    void task.run(async()=>{
      if(selected.size>1024*1024)throw new RequestError('AUTOMATION_IMPORT_FILE',400);
      const data:unknown=await selected.text().then(text=>JSON.parse(text)).catch(()=>null);
      const parsed=automationRuleBundleSchema.safeParse(data);
      if(!parsed.success)throw new RequestError('AUTOMATION_IMPORT_FILE',400);
      setBundle(parsed.data);
    });
  }
  return <IssueDialog title={w('importJson')} close={close}>
    <div className="automation-dialog-fields">
      <FilePicker accept=".json,application/json" label={w('ruleFile')} hint="automation.importHint" testId="automation-import-file"
        files={file?[file]:[]} disabled={task.busy} onFiles={readFile}/>
      {bundle&&<small role="status">{w('importCount',{n:number(bundle.rules.length)})}</small>}
      <Notice error={task.error}/>
      <div className="button-row">
        <button className="btn primary" type="button" disabled={task.busy||!bundle} onClick={()=>void task.run(async()=>{
          const imported=await command<AutomationRule[]>(base+'/rules/import','POST',bundle);
          done(imported.length);
        })}>{w('importRules')}</button>
        <button className="btn" type="button" onClick={close}>{w('cancel')}</button>
      </div>
    </div>
  </IssueDialog>;
}
