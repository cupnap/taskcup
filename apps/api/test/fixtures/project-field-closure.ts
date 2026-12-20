import type {TestContext} from 'node:test';
import type {SourceEnvironment,SourceField,SourceIssueEnvironment} from '../../src/modules/peer-sync/project-environment';
import type {SourceIssue} from '../../src/modules/peer-sync/project-source';
import {passFixture,PassSource,sourceIssue} from './project-sync-pass';

export const optional:SourceField={id:'net',name:'Вес нетто',kind:'number',global:false};
export const required:SourceField={id:'gross',name:'Вес брутто',kind:'number',global:false};
const brought:SourceIssueEnvironment={fields:{net:12.5,gross:14}};

// Issues with a required and an optional field; the values of the second one were edited in Taskcup.
export async function closureFixture(t:TestContext,count=2,pageSize=2) {
  const state={environment:{fields:[optional,required]} as SourceEnvironment};
  const answer=(number:number,environment:SourceIssueEnvironment=brought,title='Поставка '+number):SourceIssue=>({...sourceIssue(number),title,environment});
  const source=Object.assign(new PassSource(count,pageSize),{
    capabilities:{changes:'cursor' as const,webhooks:false,writeBack:'source' as const,environment:['fields' as const]},
    environment:async()=>state.environment,
    issue:(number:number)=>answer(number) as ReturnType<typeof sourceIssue>,
  });
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const [,edited]=await f.rows();
  await f.db.pool.query("UPDATE customfield_values SET value='99',number_value=99 WHERE issue_id=$1",[edited!.id]);
  await f.db.pool.query("UPDATE customfield_definitions SET required=true WHERE name='Вес брутто'");
  const values=async(visible:boolean)=>Object.fromEntries((await f.db.pool.query<{cell:string;value:number}>(`SELECT i.number||':'||r.remote_id AS cell,v.value
    FROM customfield_values v JOIN issues i ON i.id=v.issue_id JOIN peer_project_environment_refs r ON r.local_id=v.field_id AND r.kind='field'
    JOIN customfield_definitions d ON d.id=v.field_id WHERE NOT $1 OR customfield_visible(d,i.project_id,i.type_id)`,[visible])).rows.map(row=>[row.cell,row.value]));
  const cells=()=>values(true),stored=()=>values(false);
  const reports=async()=>(await f.db.pool.query<{id:string;reason:string;names:string[]|null}>(`SELECT remote_id AS id,reason,lost_values AS names
    FROM peer_project_reports WHERE reason IN ('unmapped','unread-field','unlisted-field','kept-field','partial-list') ORDER BY remote_id,reason`)).rows;
  const round=async()=>{await f.wake();await f.idle();};
  return {...f,state,answer,cells,stored,reports,round,source};
}
