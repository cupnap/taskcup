import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {sourceMarkdown} from '../../src/modules/peer-sync/providers/writeback-text';
import {SourceFailure,type ProjectSource,type SourceIssueIdentity,type SourcePatch,type SourceProject,type SourceReceipt} from '../../src/modules/peer-sync/project-source';
import {origin,passFixture,PassSource,sourceIssue} from './project-sync-pass';

export const github={provider:'github',name:'Repository',baseUrl:'https://api.github.example',remoteProject:origin.id,
  credential:{kind:'token',token:'fixture'} as object};
type Remote={title?:string;markdown?:string;updated?:string};

// A source that writes through its own connection; each hook fails a request the way the provider documentation describes.
export class WritingSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description']};
  remote=new Map<string,Remote>();
  patches:(SourcePatch & {id:string})[]=[];
  reads:string[]=[];
  writes=0;
  failWrite:(id:string,patch:SourcePatch)=>SourceFailure|undefined=()=>undefined;
  override issue=(number:number):ReturnType<typeof sourceIssue>=>{
    const base=sourceIssue(number),state=this.remote.get(base.id)??{};
    const text=state.markdown??base.description.text;
    return {...base,title:state.title??base.title,updated:state.updated??base.updated,description:{text,warnings:[],pairText:text}};
  };
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    this.reads.push(issue.id);
    return this.issue(Number(issue.key.split('-')[1]));
  }
  async checkWriteAccess() {}
  async writeBack(_project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch,_revision?:string):Promise<SourceReceipt|void> {
    this.writes++;
    const failure=this.failWrite(issue.id,patch);
    if (failure) throw failure;
    this.patches.push({...patch,id:issue.id});
    const state=this.remote.get(issue.id)??{};
    this.remote.set(issue.id,{...state,...patch.title!==undefined&&{title:patch.title},
      ...patch.description&&{markdown:sourceMarkdown(patch.description)},updated:new Date().toISOString()});
  }
}

export async function twoWay<S extends WritingSource=WritingSource>(t:TestContext,count=1,source=new WritingSource(count) as S,
  prepare?:Parameters<typeof passFixture>[3]) {
  const f=await passFixture(t,source,github,prepare);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const issueRow=async(number=1)=>(await f.db.pool.query<{title:string;description:string;state:string;parked:boolean;failures:number}>(`
    SELECT i.title,i.description,b.state,b.sync_ready_at>'9000-01-01' AS parked,b.sync_failures AS failures
    FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_passes p ON p.site_id=b.site_id
    WHERE p.source_site_id=$1 AND i.number=$2`,[f.site.id,number])).rows[0]!;
  const conflicts=async()=>(await f.db.pool.query<{field:string;winner:string}>(`
    SELECT h.old_value#>>'{}' AS field,h.new_value#>>'{}' AS winner FROM issue_history h JOIN issues i ON i.id=h.issue_id
    WHERE i.project_id=$1 AND h.field='peerSync.conflict' ORDER BY h.created_at`,[(await f.status())!.projectId])).rows;
  const patch=(path:string,body:object)=>f.request(f.admin,path,'PATCH',body).then(async res=>assert.equal(res.status,200,await res.text()));
  const describe=async(text:string,number=1,changes:object={})=>{
    const path='/issues/SHOP-'+number;
    const {descriptionVersion}=await (await f.request(f.admin,path)).json() as {descriptionVersion:number};
    await patch(path,{...changes,description:text,descriptionVersion});
  };
  const reported=async()=>(await f.db.pool.query(`SELECT FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id
    WHERE p.source_site_id=$1 AND r.reason='writeback-failed'`,[f.site.id])).rowCount!>0;
  return {...f,issueRow,conflicts,patch,describe,reported};
}
