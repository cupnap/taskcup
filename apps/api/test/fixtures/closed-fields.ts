import type {TestContext} from 'node:test';
import type {CustomFieldDefinition,CustomFieldValue,Issue,WorkflowState} from '@taskcup/shared';
import {removeTransferredFieldValues,withdrawProjectFields} from '../../src/modules/customfields';
import {issueFixture,response} from '../issues-fixture';

// An issue with a field the source of the project can hide, and one it leaves open.
export async function closedFieldsFixture(t:TestContext) {
  const f=await issueFixture(t),main='/projects/'+f.main.id;
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const create=<T>(path:string,body:object)=>f.request(f.admin,path,'POST',body).then(reply=>response<T>(reply,201));
  const seal=await create<CustomFieldDefinition>(main+'/custom-fields',{name:'Номер пломбы',kind:'text'});
  const ramp=await create<CustomFieldDefinition>(main+'/custom-fields',{name:'Рампа',kind:'text'});
  const issue=await create<Issue>(f.list,{title:'Принять контейнер',extensions:{customFields:{[seal.id]:'ПЛОМБА-7741',[ramp.id]:'Север'}}});
  const hide=(id:string,hidden:boolean|null=true)=>f.db.transaction(tx=>withdrawProjectFields(tx,f.main.id,[{id,hidden}]));
  const group=async(name:string,people:string[])=>{
    const {rows:[made]}=await f.db.pool.query<{id:string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id',[name]);
    await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,person FROM unnest($2::uuid[]) person',[made!.id,people]);
    return made!.id;
  };
  const stored=async(id:string,key=issue.id)=>(await f.db.pool.query<{value:CustomFieldValue}>('SELECT value FROM customfield_values WHERE issue_id=$1 AND field_id=$2',[key,id])).rows[0]?.value;
  const takeAway=async(fieldId:string,issueId:string)=>removeTransferredFieldValues(f.db.pool,[{fieldId,issueId,value:(await stored(fieldId,issueId))!}]);
  return {...f,mainPath:main,create,seal,ramp,issue,hide,group,stored,takeAway};
}

type Fixture=Awaited<ReturnType<typeof closedFieldsFixture>>;
type Ids={todo:string;review:string;done:string};
export async function publishWorkflow(f:Pick<Fixture,'request'|'admin'>&{mainPath:string},change:(live:WorkflowState['live'],ids:Ids)=>void):Promise<Ids> {
  const path=f.mainPath+'/workflow',state=await response<WorkflowState>(await f.request(f.admin,path),200);
  const status=(category:string)=>state.live.statuses.find(item=>item.category===category)!.id;
  const ids={todo:status('todo'),review:status('in_progress'),done:status('done')};
  change(state.live,ids);
  const saved=await response<WorkflowState>(await f.request(f.admin,path+'/draft','PUT',{version:state.version,scheme:state.live}),200);
  await response(await f.request(f.admin,path+'/publish','POST',{version:saved.version}),200);
  return ids;
}
