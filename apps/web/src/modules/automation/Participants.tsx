import type {CommentVisibility} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Loading,Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {More} from '../issues/common';
import {Choice,IdField,type EditorOptions,type Option,useWords} from './controls';

function useRoleAndGroupChoices(env:EditorOptions,kind?:'role'|'group') {
  const w=useWords();
  const list=usePages<Option>(kind ? env.directory+'/'+(kind==='role'?'roles':'groups') : null);
  const builtins=(['admin','member','viewer'] as const).map(id=>({id,name:w(id)}));
  const options=kind==='role'?[...builtins,...list.items.filter(item=>!builtins.some(r=>r.id===item.id))]:list.items;
  return {list,options};
}

export function Participant({principal,change,env}:{principal:string;change:(value:string)=>void;env:EditorOptions}) {
  const [prefix,id='']=principal.split(':');
  const kind=prefix==='group'||prefix==='user'?prefix:'role';
  const {list,options}=useRoleAndGroupChoices(env,kind==='user'?undefined:kind);
  return <div className="automation-grid">
    <Choice message="principalKind" values={['role','group','user']} value={kind} change={type=>change(type+':'+(type==='role'?'member':''))}/>
    <IdField message={kind} value={id} options={kind==='user'?env.people:options} change={value=>change(kind+':'+value)}/>
    {kind==='user'?env.more:list.hasMore&&<More busy={list.busy} more={list.more}/>}
  </div>;
}

const audienceKinds=['inherit','public','internal','role','group'] as const;
export function CommentAudience({value,change,env}:{
  value?:CommentVisibility;change:(value:CommentVisibility|undefined)=>void;env:EditorOptions;
}) {
  const {t}=useText();
  const w=useWords();
  const kind=value?.type??'inherit';
  const restricted=kind==='role'||kind==='group'?kind:undefined;
  const {list,options}=useRoleAndGroupChoices(env,restricted);
  const select=<Field label={t('issues.comment.visibility')} hint="automation.commentAudienceHint">
    <select value={kind} onChange={event=>{
      const type=audienceKinds.find(item=>item===event.currentTarget.value);
      if (!type) return;
      change(type==='inherit'?undefined:type==='role'||type==='group'?{type,id:''}:{type});
    }}>{audienceKinds.map(type=><option key={type} value={type}>{type==='inherit'?w('inheritCommentAudience'):t(`issues.comment.${type}`)}</option>)}</select>
  </Field>;
  return <div className={restricted?'automation-grid':undefined}>
    {select}
    {restricted&&<div>
      <IdField message={restricted} value={value && 'id' in value ? value.id : ''} options={options}
        change={id=>change({type:restricted,id})}/>
      {list.hasMore&&<More busy={list.busy} more={list.more}/>}
      {list.busy&&!list.loaded&&<Loading/>}
      <Notice error={list.error}/>
    </div>}
  </div>;
}
