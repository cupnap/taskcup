import {useState} from 'react';
import {DateInput} from '../../ui/DateInput';
import {Field,Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {More} from '../issues/common';
import {Choice,IdField,Toggle,useWords,type EditorOptions,type Key,type Option} from './controls';

type TextField={key:string;label:Key;type?:'long'|'date'|'datetime'|'board'|'version'|'person'|'project'|'issueType'|'priority';
  optional?:boolean;hint?:Key;machine?:boolean};
type BoolField={key:string;label:Key;type:'boolean';default?:boolean;hint?:Key};
type ChoiceField={key:string;label:Key;type:'select';values:readonly string[];labels?:readonly Key[];default?:string};
type ActionField=TextField|BoolField|ChoiceField;

export const actionGroups={
  actionGroupIssue:['automation.clone','automation.link','automation.delete-link','automation.log-work','automation.manage-watcher',
    'automation.edit-comment','automation.delete-comment','automation.delete-attachment','automation.delete-issue'],
  actionGroupProject:['automation.create-version','automation.release-version','automation.unrelease-version','automation.create-sprint'],
  actionGroupServices:['automation.request','automation.email','automation.sms','automation.sns','automation.confluence','automation.create-branch'],
} as const;
export type ActionName=typeof actionGroups[keyof typeof actionGroups][number];

const actions:Record<ActionName,readonly ActionField[]>={
  'automation.clone':[
    {key:'projectId',label:'project',type:'project',optional:true},
    {key:'title',label:'titleField',optional:true},
    {key:'description',label:'description',type:'long',optional:true},
    {key:'typeId',label:'typeId',type:'issueType',optional:true},
    {key:'priorityId',label:'priorityId',type:'priority',optional:true},
    {key:'parentId',label:'parentId',optional:true,machine:true},
    {key:'assigneeId',label:'assigneeId',type:'person',optional:true},
    {key:'includeAttachments',label:'includeAttachments',type:'boolean'},
    {key:'includeAssignee',label:'includeAssignee',type:'boolean',default:true},
    {key:'includeCustomFields',label:'includeCustomFields',type:'boolean',default:true},
  ],
  'automation.link':[{key:'targetKey',label:'targetKey',machine:true},{key:'type',label:'linkType'}],
  'automation.delete-link':[
    {key:'linkId',label:'linkId',optional:true,machine:true},
    {key:'targetKey',label:'targetKey',optional:true,machine:true},
    {key:'type',label:'linkType',optional:true},
  ],
  'automation.log-work':[
    {key:'duration',label:'duration',hint:'durationHint'},
    {key:'startedAt',label:'workStartedAt',type:'datetime',optional:true},
    {key:'comment',label:'body',type:'long',optional:true},
  ],
  'automation.manage-watcher':[
    {key:'operation',label:'watcherOperation',type:'select',values:['add','remove'],labels:['addWatcher','removeWatcher']},
    {key:'userId',label:'user',type:'person'},
  ],
  'automation.delete-issue':[],
  'automation.delete-comment':[{key:'commentId',label:'commentId',hint:'commentIdHint',machine:true}],
  'automation.edit-comment':[{key:'commentId',label:'commentId',hint:'commentIdHint',machine:true},{key:'body',label:'body',type:'long'}],
  'automation.delete-attachment':[
    {key:'attachmentId',label:'attachmentId',optional:true,machine:true},
    {key:'pattern',label:'attachmentPattern',optional:true,hint:'attachmentPatternHint',machine:true},
  ],
  'automation.create-version':[
    {key:'projectId',label:'project',type:'project',optional:true},
    {key:'name',label:'projectItemName'},
    {key:'description',label:'description',type:'long',optional:true},
    {key:'startDate',label:'startDate',type:'date',optional:true},
    {key:'releaseDate',label:'releaseDate',type:'date',optional:true},
  ],
  'automation.release-version':[
    {key:'projectId',label:'project',type:'project',optional:true},
    {key:'versionId',label:'versionId',type:'version',optional:true},
    {key:'releaseDate',label:'releaseDate',type:'date',optional:true},
    {key:'moveToId',label:'moveToId',type:'version',optional:true},
  ],
  'automation.unrelease-version':[
    {key:'projectId',label:'project',type:'project',optional:true},{key:'versionId',label:'versionId',type:'version'},
  ],
  'automation.create-sprint':[
    {key:'boardId',label:'board',type:'board'},{key:'name',label:'projectItemName'},
    {key:'goal',label:'sprintGoal',type:'long',optional:true},
    {key:'startDate',label:'startDate',type:'date',optional:true},
    {key:'endDate',label:'endDate',type:'date',optional:true},
  ],
  'automation.request':[
    {key:'method',label:'method',type:'select',values:['GET','HEAD','POST','PUT','PATCH','DELETE']},
    {key:'url',label:'url',machine:true},
    {key:'headers',label:'headers',type:'long',optional:true,machine:true},
    {key:'body',label:'requestBody',type:'long',optional:true,machine:true},
    {key:'waitForResponse',label:'waitForResponse',type:'boolean',default:true},
    {key:'idempotent',label:'idempotent',type:'boolean',hint:'idempotentHint'},
  ],
  'automation.email':[
    {key:'to',label:'recipient',hint:'recipientHint',machine:true},{key:'subject',label:'emailSubject'},
    {key:'format',label:'emailFormat',type:'select',values:['text','html'],labels:['text','html']},
    {key:'body',label:'emailBody',type:'long'},
  ],
  'automation.sms':[
    {key:'to',label:'phoneRecipient',machine:true},{key:'from',label:'phoneSender',machine:true},
    {key:'accountSid',label:'accountSid',machine:true},{key:'message',label:'smsMessage',type:'long'},
  ],
  'automation.sns':[
    {key:'region',label:'region',machine:true},{key:'target',label:'snsTarget',machine:true},
    {key:'groupId',label:'snsGroup',optional:true,machine:true},{key:'message',label:'smsMessage',type:'long'},
  ],
  'automation.confluence':[
    {key:'deployment',label:'deployment',type:'select',values:['cloud','data-center'],labels:['cloud','dataCenter']},
    {key:'url',label:'url',machine:true},{key:'spaceId',label:'spaceId',machine:true},{key:'title',label:'pageTitle'},
    {key:'parentId',label:'parentPageId',optional:true,machine:true},{key:'body',label:'pageBody',type:'long'},
  ],
  'automation.create-branch':[{key:'repositoryId',label:'repositoryId',machine:true},{key:'base',label:'branchBase',machine:true},{key:'branch',label:'branchName',machine:true}],
};
export function isActionName(name:string):name is ActionName {
  return Object.hasOwn(actions,name);
}
export function actionDefaults(name:ActionName) {
  const values:Record<string,string>={};
  for(const field of actions[name]) {
    if(field.type==='select') values[field.key]=field.default??field.values[0]!;
  }
  return values;
}
export function ActionFields({name,config,change,env}:{name:ActionName;config:Record<string,string>;
  change:(config:Record<string,string>)=>void;env:EditorOptions}) {
  const w=useWords();
  const hasBody=!(config.method==='GET'||config.method==='HEAD'||config.method===undefined);
  const projectId=config.projectId||env.projectId;
  const fieldEnv={...env,projectId:projectId?.includes('{{')?undefined:projectId,
    options:config.projectId&&config.projectId!==env.projectId?undefined:env.options};
  return <>
    <div className="automation-grid automation-action-fields">{actions[name].filter(field=>name!=='automation.request'||field.key!=='body'||hasBody)
      .map(field=><ConfigField key={field.key}
        field={{...field,
          ...(field.key==='spaceId'&&config.deployment==='data-center'&&{label:'spaceKey' as const}),
          ...(name==='automation.email'&&field.key==='body'&&config.format==='html'&&{machine:true}),
        }} env={fieldEnv}
      value={config[field.key]??''} change={value=>{
        const next={...config};
        if(value==='')delete next[field.key];
        else next[field.key]=value;
        if(field.key==='method'&&(value==='GET'||value==='HEAD'))delete next.body;
        change(next);
      }}/>)}</div>
    {name==='automation.request'&&config.waitForResponse!=='false'&&<small>{w('webhookResponseHint')}</small>}
    {['automation.request','automation.sms','automation.sns','automation.confluence'].includes(name)&&<small>{w('credentialsAfterSave')}</small>}
  </>;
}

function ConfigField({field,value,change,env}:{field:ActionField;value:string;change:(value:string)=>void;env:EditorOptions}) {
  const w=useWords();
  const label=w(field.label);
  if(field.type==='boolean')return <div>
    <Toggle label={label} checked={value?value==='true':field.default??false} change={on=>change(String(on))}/>
    {field.hint&&<small>{w(field.hint)}</small>}
  </div>;
  if(field.type==='select')return <Choice message={field.label} values={field.values} value={value||field.default||field.values[0]!}
    text={v=>field.labels?w(field.labels[field.values.indexOf(v)]!):v} change={change}/>;
  if(field.type==='long')return <div className="automation-full-field"><Field label={label} hint={field.hint?`automation.${field.hint}`:'automation.dataHint'}>
    <textarea value={value} onChange={e=>change(e.target.value)} rows={3} maxLength={4000} required={!field.optional} dir={field.machine ? 'ltr' : undefined}/></Field></div>;
  if(field.type)
    return <TypedField field={field} env={env} value={value} change={change}/>;
  return <Input dir={field.machine ? 'ltr' : undefined} label={label} hint={field.hint?`automation.${field.hint}`:undefined}
    maxLength={4000} value={value} required={!field.optional} onChange={e=>change(e.target.value)}/>;
}

function TypedField({field,env,value,change}:{field:TextField;env:EditorOptions;value:string;change:(value:string)=>void}) {
  const w=useWords();
  const [expression,setExpression]=useState(value.includes('{{'));
  const path=field.type==='board'?(env.projectId?'/projects/'+env.projectId+'/boards':'/boards'):
    field.type==='version'&&env.projectId?'/projects/'+env.projectId+'/versions/options':field.type==='project'?'/projects':null;
  const options=usePages<Option>(expression?null:path);
  const label=w(field.label);
  const required=!field.optional;
  let control;
  if(expression) control=<Input dir="ltr" label={label} required={required} value={value} onChange={e=>change(e.target.value)}/>;
  else if(field.type==='datetime') {
    const utc=value.endsWith('Z')?value.slice(0,-1):Number.isFinite(Date.parse(value))?new Date(value).toISOString().slice(0,-1):value;
    control=<DateInput label={label} kind="datetime" value={utc} required={required} onValueChange={local=>change(local?local+'Z':'')}/>;
  }
  else if(field.type==='date') control=<DateInput label={label} value={value} required={required} onValueChange={change}/>;
  else if(path||field.type==='person'||(field.type==='issueType'||field.type==='priority')&&env.options) control=<>
    <IdField message={field.label} options={field.type==='person'?env.people:field.type==='issueType'?env.options?.types??[]:
      field.type==='priority'?env.options?.priorities??[]:options.items}
      emptyLabel={field.key==='projectId'?w('currentProject'):field.key==='versionId'&&field.optional?w('nextVersion'):undefined}
      value={value} change={change} optional={!required}/>
    {field.type==='person'?env.more:options.hasMore&&<More busy={options.busy} more={options.more}/>}</>;
  else control=<Input dir="ltr" label={label} required={required} value={value} onChange={e=>change(e.target.value)}/>;
  return <div className="automation-typed-field">
    {control}
    <Toggle label={w(field.type==='person'&&field.optional?'customOrSmart':'useSmart')}
      checked={expression} change={active=>{setExpression(active);change('');}}/>
  </div>;
}
