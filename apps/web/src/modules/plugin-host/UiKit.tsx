import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {NavLink} from 'react-router-dom';
import {pluginText, type PluginContextQuery,type PluginUiData,type PluginUiInput,type PluginUiKit as Kit,type ResolvedPluginModule} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge,Field,Loading,Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {useTask} from '../../ui/hooks';

type DataValue=PluginUiData['values'][string];
type DisplayNode=Extract<Kit[number],{kind:'heading'|'text'|'badge'|'link'}>;
type ActionInput={kind:'data'}|{kind:'action';action:string;values:Record<string,DataValue>};

function useScalarText() {
  const {t,number}=useText();
  return (value:DataValue)=>typeof value==='number'?number(value) : typeof value==='boolean'
    ? t(value?'plugin-host.yes':'plugin-host.no') : value??t('issues.none');
}

export function KitDisplayNode({node,value,fullPage=false}:{
  node:DisplayNode;value?:DataValue;fullPage?:boolean;
}) {
  const {locale}=useText();
  const scalarText=useScalarText();
  const text=value===undefined?pluginText(node.text, locale):scalarText(value);
  const Heading=fullPage?'h2':'h4';
  switch (node.kind) {
    case 'heading': return <Heading>{text}</Heading>;
    case 'text': return <p>{text}</p>;
    case 'badge': return <Badge variant={node.tone??'neutral'} text={text}/>;
    case 'link': return <NavLink to={node.path}>{text}</NavLink>;
  }
}

function KitTable({node,data}:{node:Extract<Kit[number],{kind:'table'}>;data?:PluginUiData}) {
  const {t,locale}=useText();
  const scalarText=useScalarText();
  const rows=data && Object.hasOwn(data.tables,node.key)?data.tables[node.key]??[]:[];
  const caption=pluginText(node.caption, locale);
  return <div className="plugin-kit-table" tabIndex={0} role="region" aria-label={caption}>
    <table><caption>{caption}</caption><thead><tr>{node.columns.map(column=>
      <th scope="col" key={column.key}>{pluginText(column.label, locale)}</th>)}</tr></thead>
      <tbody>{rows.length?rows.map((row,index)=><tr key={index}>{node.columns.map(column=>
        <td key={column.key}>{scalarText(Object.hasOwn(row,column.key)?row[column.key]??null:null)}</td>)}</tr>)
        : <tr><td colSpan={node.columns.length}>{t('plugin-host.emptyTable')}</td></tr>}
      </tbody>
    </table>
  </div>;
}

function KitInput({input}:{input:PluginUiInput}) {
  const {locale,t}=useText();
  const props={name:input.key,required:input.required};
  const label=pluginText(input.label, locale);
  if (input.kind==='date' || input.kind==='datetime') return <DateInput label={label} kind={input.kind} {...props}/>;
  if (input.kind==='checkbox') return <label className="plugin-kit-check"><input type="checkbox" {...props}/>{label}</label>;
  return <Field label={label}>
    {input.kind==='textarea'?<textarea {...props} rows={3} maxLength={2000}/> : input.kind==='select'?
      <select {...props}><option value="">{t('issues.none')}</option>{input.options?.map(option=>
        <option key={String(option.value)} value={String(option.value)}>{pluginText(option.label, locale)}</option>)}</select>
      : <input {...props} type={input.kind} maxLength={input.kind==='text'?2000:undefined} step={input.kind==='number'?'any':undefined}/>}
  </Field>;
}

function submittedValue(input:PluginUiInput,form:FormData):DataValue {
  if (input.kind==='checkbox') return form.has(input.key);
  const raw=form.get(input.key);
  if (typeof raw!=='string' || raw==='') return null;
  if (input.kind==='number') return Number(raw);
  if (input.kind==='select') return input.options?.find(option=>String(option.value)===raw)?.value??null;
  if (input.kind==='datetime') {
    const parsed=new Date(raw);
    return Number.isFinite(parsed.getTime())?parsed.toISOString():null;
  }
  return raw;
}

function KitForm({node,busy,run}:{
  node:Extract<Kit[number],{kind:'form'}>;busy:boolean;run:(input:ActionInput)=>void;
}) {
  const {locale}=useText();
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const values=Object.fromEntries(node.inputs.map(input=>[input.key,submittedValue(input,form)]));
    run({kind:'action',action:node.action,values});
  }
  return <form className="stack plugin-kit-form" onSubmit={submit}>
    {node.inputs.map(input=><KitInput key={input.key} input={input}/>)}
    <button className="btn primary" type="submit" disabled={busy}>{pluginText(node.submit, locale)}</button>
  </form>;
}

export function PluginUiKit({item,title,showTitle,context}:{
  item:ResolvedPluginModule;title:string;showTitle:boolean;context:PluginContextQuery;
}) {
  const {t,locale}=useText();
  const [data,setData]=useState<PluginUiData>();
  const pending=useRef(false);
  const {run:task,busy,error,success}=useTask();
  const {slot,projectId,issueId}=context;
  const invoke=useCallback((input:ActionInput)=>command<PluginUiData>(
    '/plugins/ui/'+item.installationId+'/'+item.key,'POST',{...input,version:item.version,context:{slot,projectId,issueId}},
  ),[issueId,item.installationId,item.key,item.version,projectId,slot]);
  useEffect(()=>{
    if (!item.uiHasData) return;
    let active=true;
    void task(async ()=>{
      try {
        const next=await invoke({kind:'data'});
        if (active) setData(next);
      } catch (error) {if (active) throw error;}
    });
    return ()=>{active=false;};
  },[invoke,item.uiHasData,task]);
  function act(input:ActionInput) {
    if (busy || pending.current) return;
    pending.current=true;
    const trigger=document.activeElement;
    void task(async ()=>{
      const next=await invoke(input);
      setData(previous=>previous?{values:{...previous.values,...next.values},tables:{...previous.tables,...next.tables}}:next);
    },'plugin-host.actionDone').finally(()=>{
      pending.current=false;
      requestAnimationFrame(()=>{
        if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement===document.body) trigger.focus();
      });
    });
  }
  function retryData() {
    if (busy) return;
    void task(async()=>setData(await invoke({kind:'data'})));
  }
  return <section className="plugin-module plugin-ui-kit" aria-label={title} aria-busy={busy}>
    {showTitle && <h3>{title}</h3>}
    {busy && !data && item.uiHasData && <Loading/>}
    <Notice error={error} success={success}/>
    {error && item.uiHasData && !data && <button className="btn" type="button" onClick={retryData}>{t('plugin-host.unavailableRetry')}</button>}
    {item.ui?.map((node,index)=>{
      const key=node.kind+':'+index;
      if (item.uiCanInvoke===false && (node.kind==='button' || node.kind==='form')) return null;
      if (node.kind==='button') return <button key={key} type="button" className="btn" disabled={busy}
        onClick={()=>act({kind:'action',action:node.action,values:{}})}>{pluginText(node.text, locale)}</button>;
      if (node.kind==='form') return <KitForm key={node.key} node={node} busy={busy} run={act}/>;
      if (node.kind==='table') return <KitTable key={node.key} node={node} data={data}/>;
      const value='dataKey' in node && node.dataKey && data && Object.hasOwn(data.values,node.dataKey)
        ? data.values[node.dataKey] : undefined;
      return <KitDisplayNode key={key} node={node} value={value} fullPage={!showTitle}/>;
    })}
  </section>;
}
