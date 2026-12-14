import {Inject,Injectable} from '@nestjs/common';
import {type Actor,type VcsProvider} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database} from '../../core';
import {siteOutbound,type OutboundOptions} from '../../core/outbound';
import {adapterFor} from './provider';
import {VcsConnections} from './connections';

type Connection=Pick<PoolClient,'query'>;
type BranchTarget={provider:VcsProvider;baseUrl:string;externalId:string;path:string;token:string};
type RefItem={object?:{sha?:unknown};commit?:{id?:unknown};target?:{hash?:unknown};id?:unknown}|null;
// Where each provider reads a ref and how it creates a branch from a commit.
type BranchApi={ref:(name:string)=>string;create:string;body:(name:string,sha:string)=>unknown;sha:(item:RefItem)=>unknown};
const invalid=()=>new ApiError(400,'AUTOMATION_DELIVERY_REJECTED','Git provider rejected the branch request');
const missing=()=>new ApiError(404,'NOT_FOUND','Mapped Git repository not found');
const shaPattern=/^[\da-f]{40}(?:[\da-f]{24})?$/i;
const encodedPath=(path:string)=>path.split('/').map(encodeURIComponent).join('/');
// A connection URL may already name the provider's API root.
const apiRoot=(baseUrl:string,root:RegExp,fallback:string)=>root.test(new URL(baseUrl).pathname) ? '' : fallback;

function branchApi(target:BranchTarget):BranchApi {
  const repository=encodedPath(target.path);
  switch (target.provider) {
    case 'gitlab': {
      const prefix='/api/v4/projects/'+encodeURIComponent(target.externalId)+'/repository/branches';
      return {ref:name=>prefix+'/'+encodeURIComponent(name),create:prefix,body:(branch,ref)=>({branch,ref}),sha:item=>item?.commit?.id};
    }
    case 'github': {
      const prefix='/repos/'+repository+'/git';
      return {ref:name=>prefix+'/ref/heads/'+encodedPath(name),create:prefix+'/refs',
        body:(name,sha)=>({ref:'refs/heads/'+name,sha}),sha:item=>item?.object?.sha};
    }
    case 'bitbucket': {
      const prefix='/2.0/repositories/'+repository+'/refs/branches';
      return {ref:name=>prefix+'/'+encodeURIComponent(name),create:prefix,body:(name,hash)=>({name,target:{hash}}),
        sha:item=>item?.target?.hash};
    }
    case 'gitea': {
      const prefix=apiRoot(target.baseUrl,/\/api\/v1\/?$/,'/api/v1')+'/repos/'+repository+'/branches';
      return {ref:name=>prefix+'/'+encodeURIComponent(name),create:prefix,
        body:(name,sha)=>({new_branch_name:name,old_ref_name:sha}),sha:item=>item?.commit?.id};
    }
    case 'bitbucket-dc': {
      const [project,slug]=target.path.split('/').map(encodeURIComponent);
      const prefix=apiRoot(target.baseUrl,/\/rest\/api\/(?:latest|1\.0)\/?$/i,'/rest/api/latest')+'/projects/'+project+'/repos/'+slug;
      return {ref:name=>prefix+'/commits/'+encodeURIComponent(name),create:prefix+'/branches',
        body:(name,startPoint)=>({name,startPoint}),sha:item=>item?.id};
    }
  }
}

@Injectable()
export class VcsBranchWriter {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(VcsConnections) private readonly connections:VcsConnections) {}

  async target(client:Connection,actors:readonly Actor[],projectId:string,issueId:string|null,repositoryId:string):Promise<BranchTarget> {
    for (const actor of actors) {
      if (!await this.access.can(actor,'vcs.view',{projectId,issueId:issueId??undefined},client,'read') ||
        !await this.access.can(actor,'issue.edit',{projectId,issueId:issueId??undefined},client,'write')) throw missing();
    }
    const {rows:[row]}=await client.query<{externalId:string;path:string;connectionId:string}>(`SELECT r.external_id AS "externalId",r.path,
      r.connection_id AS "connectionId" FROM vcs_repository_projects m JOIN vcs_repositories r ON r.id=m.repository_id
      WHERE m.project_id=$1 AND r.id=$2 FOR SHARE OF r,m`,[projectId,repositoryId]);
    if (!row) throw missing();
    const connection=await this.connections.config(row.connectionId,client,true);
    const token=connection && await this.connections.apiToken(row.connectionId,client);
    if (!connection || !token) throw missing();
    return {...row,provider:connection.provider,baseUrl:connection.baseUrl,token};
  }

  async create(target:BranchTarget,name:string,base:string,signal:AbortSignal) {
    const adapter=adapterFor(target.provider);
    if (!adapter) throw invalid();
    const segments=target.path.split('/');
    if (target.provider==='gitlab' ? !/^\d+$/.test(target.externalId) :
      segments.length!==2 || segments.some(segment=>!segment || segment==='.' || segment==='..')) throw invalid();
    const api=branchApi(target);
    const headers={accept:'application/json',...adapter.auth(target.token)};
    const outbound=siteOutbound(this.db.pool);
    const request=(path:string,options:OutboundOptions={})=>outbound.request(target.baseUrl.replace(/\/+$/,'')+path,{signal,headers,...options});
    const hash=async (ref:string) => {
      const {status,body}=await request(api.ref(ref));
      if (status===404) return undefined;
      if (status<200 || status>=300) throw invalid();
      let item:RefItem;
      try {item=JSON.parse(body.toString()) as RefItem;} catch {throw invalid();}
      const sha=api.sha(item);
      if (typeof sha!=='string' || !shaPattern.test(sha)) throw invalid();
      return sha.toLowerCase();
    };
    const desired=shaPattern.test(base)?base.toLowerCase():await hash(base);
    if (!desired) throw invalid();
    if (await hash(name)===desired) return {name};
    const result=await request(api.create,{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify(api.body(name,desired))});
    if (result.status>=200 && result.status<300) return {name};
    if ([400,409,422].includes(result.status) && await hash(name)===desired) return {name};
    throw invalid();
  }
}
