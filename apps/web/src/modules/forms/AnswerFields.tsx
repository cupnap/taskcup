import {useId,useMemo,useRef,useState} from 'react';
import {markdownToDocument,visibleFormFields,type FormAnswers,type FormField} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {useSitePresentation} from '../admin-settings/presentation';
import {Field} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {formatCalendarDay,instantAt,zonedDateTime} from '../../ui/DateTimeInput';
import {formatCalendarInput} from '../../ui/calendar-value';
import {RichView} from '../../ui/editor';
import {FilePicker} from '../../ui/FilePicker';
import {Icon} from '../../ui/icon';
import {attachmentUrl,splitLabels} from '../issues/api';
import type {FormFiles} from './form-files';
import {isFormReferenceKind} from './ReferenceOptions';

type FieldDisplay = Omit<FormField,'mapping'>;
type Answer = FormAnswers[string];
type Attachment = {id:string;name:string};
type AnswerInputProps = {
  field:FieldDisplay;
  value:Answer|undefined;
  change:(value:Answer)=>void;
  initial?:boolean;
  validateRequired:boolean;
  files?:File[];
  changeFiles?:(files:File[])=>void;
  attachments?:Attachment[];
  issueKey?:string;
};

function strings(value:Answer|undefined) {
  return Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
}

function tableRows(value:Answer|undefined) {
  return Array.isArray(value)?value.filter((item):item is string[]=>Array.isArray(item)):[];
}

function Section({field}:{field:FieldDisplay}) {
  const document=useMemo(()=>markdownToDocument(field.content??''),[field.content]);
  return <section className="forms-answer-section">
    <h3>{field.label}</h3>
    <RichView document={document}/>
  </section>;
}

function Labels({field,value,change,required}:{field:FieldDisplay;value:Answer|undefined;change:(value:Answer)=>void;required:boolean}) {
  const [text,setText]=useState(()=>strings(value).join(', '));
  return <Field label={field.label} hint={field.help?undefined:'forms.labelsHint'} hintText={field.help}>
    <input type="text" required={required} maxLength={1980} value={text} onChange={event=>{
      const next=event.currentTarget.value;
      setText(next);
      change([...new Set(splitLabels(next))]);
    }}/>
  </Field>;
}

function Cascade({field,value,change,required}:{
  field:FieldDisplay;value:Answer|undefined;change:(value:Answer)=>void;required:boolean;
}) {
  const {t}=useText();
  const [parent='',child='']=strings(value);
  const roots=field.options.filter(option=>!option.parent);
  const children=field.options.filter(option=>option.parent===parent);
  return <div className="forms-grid">
    <Field label={field.label} hintText={field.help}>
      <select value={parent} required={required} onChange={event=>{
        const next=event.currentTarget.value;
        change(next?[next]:null);
      }}>
        <option value="">{t('forms.choose')}</option>
        {roots.map(option=><option value={option.value} key={option.value}>{option.label}</option>)}
      </select>
    </Field>
    <Field label={t('forms.cascadeChild',{name:field.label})}>
      <select value={child} disabled={!parent||!children.length} onChange={event=>{
        const next=event.currentTarget.value;
        change(next?[parent,next]:[parent]);
      }}>
        <option value="">{t('forms.choose')}</option>
        {children.map(option=><option value={option.value} key={option.value}>{option.label}</option>)}
      </select>
    </Field>
  </div>;
}

function AnswerTable({field,rows,change}:{field:FieldDisplay;rows:string[][];change?:(value:Answer)=>void}) {
  const {t,number}=useText();
  const columns=field.columns??[];
  const table=useRef<HTMLTableElement>(null);
  const add=useRef<HTMLButtonElement>(null);
  function focusRow(index:number) {
    window.requestAnimationFrame(()=>{
      const input=table.current?.tBodies[0]?.rows[index]?.querySelector<HTMLInputElement>('input');
      (input??add.current)?.focus();
    });
  }
  return <div className="forms-answer-table">
    {field.help&&<p className="muted">{field.help}</p>}
    <div className="forms-table-scroll" tabIndex={columns.length>2?0:undefined}
      role={columns.length>2?'group':undefined} aria-label={columns.length>2?field.label:undefined}>
      <table ref={table} aria-label={field.label}>
        {change&&<caption>{field.label}</caption>}
        <thead><tr>
          {columns.map((column,index)=><th key={index} scope="col">{column}</th>)}
          {change&&<th scope="col"><span className="sr-only">{t('forms.tableActions')}</span></th>}
        </tr></thead>
        <tbody>{rows.map((row,index)=><tr key={index}>
          {columns.map((column,col)=><td key={col}>{change
            ? <input aria-label={t('forms.tableCell',{row:number(index+1),column})} maxLength={1000} value={row[col]??''}
              onChange={event=>{
                const next=event.currentTarget.value;
                change(rows.map((entry,i)=>i===index?entry.map((value,j)=>j===col?next:value):entry));
              }}/>
            : row[col]}</td>)}
          {change&&<td><button type="button" className="icon-btn" aria-label={t('forms.removeRow',{row:number(index+1)})}
            onClick={()=>{
              change(rows.filter((_,i)=>i!==index));
              focusRow(Math.min(index,rows.length-2));
            }}><Icon name="close"/></button></td>}
        </tr>)}</tbody>
      </table>
    </div>
    {change&&<button type="button" ref={add} className="btn" disabled={rows.length>=100}
      onClick={()=>{
        change([...rows,columns.map(()=>'')]);
        focusRow(rows.length);
      }}>{t('forms.addRow')}</button>}
  </div>;
}

function AttachedFiles({value,attachments,issueKey,remove}:{
  value:Answer|undefined;attachments?:Attachment[];issueKey?:string;remove?:(id:string)=>void;
}) {
  const {t}=useText();
  const files=strings(value).flatMap(id=>attachments?.find(item=>item.id===id)??[]);
  if (!files.length) return null;
  return <ul className="forms-answer-files">
    {files.map(file=><li key={file.id}>
      {issueKey?<a href={attachmentUrl(issueKey,file.id)} download>{file.name}</a>:file.name}
      {remove&&<button type="button" className="icon-btn" aria-label={t('forms.removeFile',{name:file.name})}
        onClick={()=>remove(file.id)}><Icon name="close"/></button>}
    </li>)}
  </ul>;
}

function AnswerInput({field,value,change,initial,validateRequired,files,changeFiles,attachments,issueKey}: AnswerInputProps) {
  const {t}=useText();
  const {user}=useSession();
  const {settings}=useSitePresentation();
  const timeZone=user?.timeZone??settings?.timeZone??'UTC';
  const id=useId();
  const text=typeof value==='string'?value:'';
  const required=validateRequired&&field.required;
  if (field.kind==='section') return <Section field={field}/>;
  if (field.kind==='table') return <AnswerTable field={field} rows={tableRows(value)} change={change}/>;
  if (field.kind==='labels') return <Labels field={field} value={value} change={change} required={required}/>;
  if (field.kind==='cascade') return <Cascade field={field} value={value} change={change} required={required}/>;
  if (field.kind==='attachment') return <div className="forms-stack forms-tight">
    <FilePicker label={field.label} files={files} onFiles={selected=>changeFiles?.(selected)} multiple hint="forms.fileHint"
      disabled={!changeFiles}/>
    {field.help&&<p className="muted">{field.help}</p>}
    <AttachedFiles value={value} attachments={attachments} issueKey={issueKey}
      remove={changeFiles&&((id)=>change(strings(value).filter(item=>item!==id)))}/>
  </div>;
  if (field.kind==='date'||field.kind==='time')
    return <DateInput label={field.label} hint={field.help} value={text} kind={field.kind} required={required} onValueChange={next=>change(next||null)}/>;
  if (field.kind==='datetime') {
    const clock=text && /(?:Z|[+-]\d{2}:?\d{2})$/.test(text) ? zonedDateTime(text,timeZone) : undefined;
    return <DateInput label={field.label} hint={field.help} value={clock?clock.day+'T'+clock.time:text} kind="datetime" required={required}
      onValueChange={next=>{
        if (!next) change(null);
        else {
          const [day,time]=next.split('T');
          // Leave an invalid local instant for validation instead of clearing an optional answer.
          change(instantAt(day!,time!,timeZone)??next);
        }
      }}/>;
  }
  if (field.kind==='radio'||field.kind==='multiselect'||field.kind==='checkboxes'||field.kind==='multiuser'||field.kind==='multigroup') {
    const radio=field.kind==='radio';
    const chosen=strings(value);
    return <fieldset className="forms-choices" aria-describedby={field.help||field.required?id:undefined}>
      <legend>{field.label}</legend>
      {(field.help||field.required)&&<div id={id}>
        {field.help&&<small>{field.help}</small>}
        {field.required&&<span className="sr-only">{t('forms.required')}</span>}
      </div>}
      {field.kind==='multigroup'&&!field.options.length&&<small>{t('forms.noChoices')}</small>}
      {field.options.map(option=><label className="forms-check" key={option.value}>
        <input type={radio?'radio':'checkbox'} name={id} checked={radio?value===option.value:chosen.includes(option.value)}
          required={radio&&required} onChange={event=>change(radio?option.value:
            event.currentTarget.checked?[...chosen,option.value]:chosen.filter(item=>item!==option.value))}/>
        <span>{option.label}</span>
      </label>)}
    </fieldset>;
  }
  const props={required,'aria-required':field.required||undefined,'data-initial-focus':initial||undefined};
  const {min,max,minLength,maxLength}=field.validation??{};
  if (field.kind==='textarea') return <Field label={field.label} hintText={field.help}>
    <textarea {...props} rows={4} minLength={minLength} maxLength={maxLength??20000} value={text} onChange={event=>change(event.currentTarget.value||null)}/>
  </Field>;
  if (field.kind==='select'||field.kind==='boolean'||field.kind==='user'||
      field.kind==='group'||field.kind==='parent'||field.kind==='sprint') return <Field label={field.label} hintText={field.help}>
    {field.kind!=='boolean'?<select {...props} value={text} onChange={event=>change(event.currentTarget.value||null)}>
      <option value="">{t(isFormReferenceKind(field.kind)&&!field.options.length?'forms.noChoices':'forms.choose')}</option>
      {field.options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
    </select>:<select {...props} value={value==null?'':String(value)} onChange={event=>{
      const selected=event.currentTarget.value;
      change(selected?selected==='true':null);
    }}>
      <option value="">{t('forms.choose')}</option>
      <option value="true">{t('forms.yes')}</option>
      <option value="false">{t('forms.no')}</option>
    </select>}
  </Field>;
  if (field.kind==='number') return <Field label={field.label} hintText={field.help}>
    <input {...props} type="number" step="any" min={min} max={max} defaultValue={typeof value==='number'?value:undefined}
      onChange={event=>{
        const input=event.currentTarget;
        if (!input.validity.badInput) change(Number.isFinite(input.valueAsNumber)?input.valueAsNumber:null);
      }}/>
  </Field>;
  return <Field label={field.label} hintText={field.help}>
    <input {...props} type={field.kind==='email'?'email':field.kind==='url'?'url':'text'} value={text} minLength={minLength} maxLength={Math.min(maxLength??255,255)}
      pattern={field.kind==='url'?'https?://.+':undefined}
      onChange={event=>change(event.currentTarget.value||null)}/>
  </Field>;
}

export function AnswerFields({fields,answers,change,validateRequired=true,files,changeFiles,attachments,issueKey}:{
  fields:FieldDisplay[];answers:FormAnswers;validateRequired?:boolean;change:(id:string,value:Answer)=>void;
  files?:FormFiles;changeFiles?:(id:string,files:File[])=>void;attachments?:Attachment[];issueKey?:string;
}) {
  return <div className="forms-answer-fields">
    {visibleFormFields(fields,answers).map((field,index)=><div data-required={field.required||undefined} key={field.id}>
      <AnswerInput field={field} value={answers[field.id]} change={value=>change(field.id,value)}
        files={files?.[field.id]} changeFiles={changeFiles&&((files)=>changeFiles(field.id,files))}
        attachments={attachments} issueKey={issueKey} initial={index===0} validateRequired={validateRequired}/>
    </div>)}
  </div>;
}

export function showAnswerErrors(fields:FieldDisplay[],answers:FormAnswers,complete:boolean,files:FormFiles={}) {
  return visibleFormFields(fields,answers).find(field=>{
    const value=answers[field.id];
    const {min,max,minLength,maxLength}=field.validation??{};
    const empty=value==null || (typeof value==='string'&&!value.trim()) || (Array.isArray(value)&&!value.length);
    const length=typeof value==='string'?Array.from(value).length:undefined;
    const fileCount=(files[field.id]?.length??0)+strings(value).length;
    return complete && field.required && empty && (field.kind!=='attachment'||!fileCount) ||
      field.kind==='attachment' && fileCount>10 ||
      field.kind==='datetime' && typeof value==='string' && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ||
      length!==undefined && (minLength!==undefined && length<minLength || maxLength!==undefined && length>maxLength) ||
      typeof value==='number' && (min!==undefined && value<min || max!==undefined && value>max);
  });
}

export function ResponseDetails({fields,answers,attachments,issueKey}: {
  fields:FieldDisplay[];answers:FormAnswers;attachments?:Attachment[];issueKey?:string;
}) {
  const {t,number,date,locale}=useText();
  function describe(field:FieldDisplay) {
    const value=answers[field.id];
    const label=(option:string)=>field.options.find(candidate=>candidate.value===option)?.label??
      (isFormReferenceKind(field.kind)?t('forms.noAnswer'):option);
    if (value==null || value==='') return t('forms.noAnswer');
    if (typeof value==='boolean') return t(value?'forms.yes':'forms.no');
    if (typeof value==='number') return number(value);
    if (field.kind==='attachment') return strings(value).some(id=>attachments?.some(item=>item.id===id))
      ? <AttachedFiles value={value} attachments={attachments} issueKey={issueKey}/>:t('forms.noAnswer');
    if (field.kind==='table') return tableRows(value).length?<AnswerTable field={field} rows={tableRows(value)}/>:t('forms.noAnswer');
    if (field.kind==='cascade') return strings(value).map(label).join(' / ')||t('forms.noAnswer');
    if (Array.isArray(value)) return value.length?new Intl.ListFormat(locale).format(strings(value).map(label)):t('forms.noAnswer');
    if (field.kind==='date') return formatCalendarDay(value,locale);
    if (field.kind==='datetime') return date(value);
    if (field.kind==='time') return formatCalendarInput(value,'time',locale);
    return label(value);
  }
  return <dl className="forms-response-details">
    {visibleFormFields(fields,answers).map(field=>field.kind==='section'
      ? <div key={field.id}><dt className="sr-only">{field.label}</dt><dd><Section field={field}/></dd></div>
      : <div key={field.id}><dt>{field.label}</dt><dd>{describe(field)}</dd></div>)}
  </dl>;
}
