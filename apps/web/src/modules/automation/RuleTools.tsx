import {useState,type FormEvent} from 'react';
import type {AutomationRule} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Input,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog} from '../issues/common';
import {Choice,Toggle,useWords,type Key} from './controls';
import {exportRule} from './Library';

const credentialsActions=new Set(['automation.request','automation.sms','automation.sns','automation.confluence']);

export function RuleTools({base,rule,close,changed}:{base:string;rule:AutomationRule;close:()=>void;changed:()=>void}) {
  const w=useWords();
  const {number}=useText();
  const [view,setView]=useState<'actions'|'copy'|'webhook'|'credentials'>('actions');
  const [name,setName]=useState(w('copyName',{name:rule.name}).slice(0,120));
  const task=useTask();
  const path=base+'/rules/'+rule.id;
  const credentialsSteps=rule.steps.flatMap((step,index)=>step.kind==='extension'&&credentialsActions.has(step.name)
    ?[{name:step.name,index}]:[]);
  function toggle() {
    void task.run(async()=>{
      await command(path+'/enabled','PATCH',{version:rule.version,enabled:!rule.enabled});
      changed();
    });
  }
  function copy(e:FormEvent) {
    e.preventDefault();
    void task.run(async()=>{
      await command(path+'/copy','POST',{name});
      changed();
    });
  }
  function show(next:typeof view) {
    task.clear();
    setView(next);
  }
  const title=view==='webhook'?w('webhookConfigure'):view==='credentials'?w('secretsConfigure'):
    view==='copy'?w('copyRule'):w('ruleTools',{name:rule.name});
  return <IssueDialog key={view} title={title} close={close}>
    {view==='actions'&&<div className="automation-tools">
      <button data-initial-focus type="button" className="btn" disabled={task.busy} onClick={toggle}>
        <Icon name="bolt"/>{w(rule.enabled?'disableNow':'enableNow')}</button>
      <button type="button" className="btn" onClick={()=>show('copy')} disabled={task.busy}>
        <Icon name="copy"/>{w('copyRule')}</button>
      <button type="button" className="btn" disabled={task.busy} onClick={()=>void task.run(()=>exportRule(base,rule.id))}>
        <Icon name="download"/>{w('exportJson')}</button>
      {rule.trigger.kind==='webhook'&&<button type="button" className="btn" onClick={()=>show('webhook')} disabled={task.busy}>
        <Icon name="broadcast"/>{w('webhookConfigure')}</button>}
      {!!credentialsSteps.length&&<button type="button" className="btn" onClick={()=>show('credentials')} disabled={task.busy}>
        <Icon name="key"/>{w('secretsConfigure')}</button>}
      <Notice error={task.error}/>
    </div>}
    {view==='copy'&&<form className="automation-dialog-fields" onSubmit={copy}>
      <Input label={w('name')} data-initial-focus maxLength={120} value={name} onChange={e=>setName(e.target.value)} required/>
      <Notice error={task.error}/>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{w('createCopy')}</button>
        <button className="btn" type="button" onClick={()=>show('actions')}>{w('cancel')}</button>
      </div>
    </form>}
    {view==='webhook'&&<WebhookSetup path={path} ruleId={rule.id} configured={rule.webhookConfigured??false}/>}
    {view==='credentials'&&<Credentials path={path} version={rule.version} steps={credentialsSteps.map(({name,index})=>({
      index,name,label:w('joined',{label:w('step',{n:number(index+1)}),kind:w(name as Key)}),
    }))}/>}
  </IssueDialog>;
}

function CopyValue({value}:{value:string}) {
  const w=useWords();
  const [status,setStatus]=useState<'ok'|'error'>();
  return <div className="automation-clipboard">
    <button className="btn" type="button" disabled={!value} onClick={()=>void (async()=>{
      try {
        await navigator.clipboard.writeText(value);
        setStatus('ok');
      } catch {
        setStatus('error');
      }
    })()}><Icon name="copy"/>{w('copyValue')}</button>
    {value&&status&&<small role="status">{w(status==='ok'?'valueCopied':'copyFailed')}</small>}
  </div>;
}

function WebhookSetup({path,ruleId,configured}:{path:string;ruleId:string;configured:boolean}) {
  const w=useWords();
  const [secret,setSecret]=useState('');
  const [show,setShow]=useState(false);
  const [revision,bump]=useState(0);
  const task=useTask();
  const endpoint=window.location.origin+'/api/automation/webhook/'+ruleId;
  function generate() {
    task.clear();
    editSecret(Array.from(crypto.getRandomValues(new Uint8Array(32)),byte=>byte.toString(16).padStart(2,'0')).join(''));
  }
  function editSecret(value:string) {
    setSecret(value);
    bump(n=>n+1);
  }
  return <form className="automation-dialog-fields" onSubmit={e=>{
    e.preventDefault();
    void task.run(async()=>{
      await command(path+'/webhook-secret','POST',{secret});
      editSecret('');
      setShow(false);
    },'automation.savedSecret');
  }}>
    <Input dir="ltr" data-initial-focus label={w('webhookUrl')} value={endpoint} readOnly onFocus={e=>e.currentTarget.select()}/>
    <CopyValue value={endpoint}/>
    <small>{w(configured||task.success?'webhookConfigured':'webhookUnconfigured')}</small>
    <Input dir="ltr" label={w('webhookSecret')} hint="automation.webhookInstructions" type={show?'text':'password'} autoComplete="off" minLength={32} maxLength={128}
      value={secret} onChange={e=>editSecret(e.target.value)} required/>
    {secret&&<Toggle label={w('showSecret')} checked={show} change={setShow}/>}
    <div className="button-row">
      <button type="button" className="btn" disabled={task.busy} onClick={generate}>{w('webhookGenerate')}</button>
      <CopyValue key={revision} value={secret}/>
    </div>
    <Notice error={task.error} success={task.success}/>
    <div className="button-row"><button className="btn primary" disabled={task.busy||!secret}>{w('saveSecret')}</button></div>
  </form>;
}

function Credentials({path,version,steps}:{path:string;version:number;steps:{name:string;label:string;index:number}[]}) {
  const [selected,select]=useState(String(steps[0]!.index));
  const step=steps.find(item=>String(item.index)===selected)!;
  return <div className="automation-dialog-fields">
    {steps.length>1&&<Choice message="kind" values={steps.map(item=>String(item.index))} value={selected}
      text={index=>steps.find(item=>String(item.index)===index)!.label} change={select}/>}
    <CredentialForm key={selected} path={path+'/outgoing-credentials/'+selected} version={version} action={step.name}/>
  </div>;
}

function CredentialForm({path,version,action}:{path:string;version:number;action:string}) {
  const w=useWords();
  const saved=useResource<{configured:boolean}>(path);
  const task=useTask();
  const [secret,setSecret]=useState('');
  const [header,setHeader]=useState('Authorization');
  return <form className="automation-dialog-fields" onSubmit={e=>{
    e.preventDefault();
    void task.run(async()=>{
      await command(path,'PUT',{version,secret,...(action==='automation.request'&&{header})});
      setSecret('');
      saved.refresh();
    },'automation.savedSecret');
  }}>
    {!saved.data&&!saved.error&&<Loading/>}
    {saved.data&&<small>{w(saved.data.configured?'secretConfigured':'secretUnset')}</small>}
    <Input label={w('secretValue')} data-initial-focus hint={action==='automation.sns'?'automation.snsSecretHint':undefined}
      type="password" autoComplete="off" required maxLength={4096} value={secret} onChange={e=>setSecret(e.target.value)}/>
    {action==='automation.request'&&<Input dir="ltr" label={w('secretHeader')} required value={header} onChange={e=>setHeader(e.target.value)}/>}
    <Notice error={task.error??saved.error} success={task.success}/>
    <div className="button-row">
      <button className="btn primary" disabled={task.busy||!secret}>{w('saveSecret')}</button>
      {saved.data?.configured&&<button type="button" className="btn" disabled={task.busy} onClick={()=>void task.run(async()=>{
        await command(path,'DELETE');
        setSecret('');
        saved.refresh();
      })}>{w('secretRemove')}</button>}
    </div>
  </form>;
}
