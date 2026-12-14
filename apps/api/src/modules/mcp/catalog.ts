import {Inject,Injectable,Logger} from '@nestjs/common';
import {taskcupUnion,taskcupNumber,taskcupRecord,scopesForAction,tokenAllows,validationIssues,type Action,type Actor,type McpSettings} from '@taskcup/shared';
import {z,ZodError} from 'zod';
import {documentSchema} from '../../core/schema-document';
import {AccessService,Database,ApiError,errorDiagnostics,statusOf,type ActorRequest} from '../../core';
import {clientAddress} from '../../core/client-address';
import {issuer,mcpResource} from '../../core/oauth-resources';
import {auditContext,auditId,clientFamily} from '../../core/audit';
import {pageReadWork,pointsQuotaReason} from '../../core/api-admission';
import {requireLiveMutationToken} from '../../core/token-admission';
import {queryPage} from '../../core/pagination';
import {McpSettingsService} from './settings';
import {checkClient,policyActor} from './admission';
import type {PoolClient} from 'pg';
import {type TaskcupTool} from './tools';

export const MCP_TOOLS=Symbol('MCP tool adapters');
export class RpcError extends Error {
  constructor(readonly code:number,message:string,readonly status=400,readonly data?:unknown){super(message);}
}
const unavailable=()=>new RpcError(-32602,'Unknown tool');
const cursor=z.string().min(1).max(4096);
const listParams=z.object({cursor:cursor.optional()}).strict();
const discoverInput=z.object({query:z.string().max(200).default(''),cursor:cursor.optional()}).strict();
const executeInput=z.object({tool:z.string().min(1).max(128),arguments:taskcupRecord(z.string(),z.unknown()).default({})}).strict();
const callParams=z.object({name:z.string().min(1).max(128),arguments:taskcupRecord(z.string(),z.unknown()).default({})}).strict();
const readOnly=(tool:TaskcupTool)=>tool.readOnly??(tool.group==='read'||tool.group==='search');
const destructive=(tool:TaskcupTool)=>tool.destructive??!readOnly(tool);
function executor(tool:TaskcupTool){
  return tool.group==='delete'?'executeDestructive':readOnly(tool)?'executeRead':'executeWrite';
}
const schemaFor = (schema:z.ZodType) => documentSchema(schema,{pipes:'all'});
function describe(name:string,description:string,input:z.ZodType,read:boolean,harmful:boolean,idempotent:boolean,output?:z.ZodType){
  const detail=z.object({path:z.array(taskcupUnion([z.string(),taskcupNumber()])),code:z.string(),message:z.string()});
  const error=schemaFor(z.object({status:taskcupNumber().int(),code:z.string(),message:z.string(),details:z.array(detail).optional()}));
  const outputSchema={type:'object',properties:{data:output?schemaFor(output):{},truncated:{type:'boolean'},error},
    oneOf:[{required:['data','truncated']},{required:['error']}]};
  return {name,description,inputSchema:schemaFor(input),outputSchema,
    annotations:{readOnlyHint:read,destructiveHint:harmful,idempotentHint:idempotent,openWorldHint:false}};
}
const discovery=describe('discover','Find available Taskcup tools by topic, operation or name. Returns their argument schemas and execution pathways.',
  discoverInput,true,false,true);
const executors=['executeRead','executeWrite','executeDestructive'].map(name=>describe(name,
  'Run a discovered '+({executeRead:'read-only',executeWrite:'write',executeDestructive:'destructive'}[name])+' Taskcup operation with explicit arguments.',
  executeInput,name==='executeRead',name!=='executeRead',name!=='executeWrite'));
function matchingCredential(tool:TaskcupTool,actor:Actor){
  const token=actor.token;
  return !tool.serviceAccountOnly || Boolean(token?.serviceAccount && !token.oauthClientId && !token.pluginInstallationId);
}
function allowed(tool:TaskcupTool,actor:Actor,settings:McpSettings){
  return settings.groups.includes(tool.group) && matchingCredential(tool,actor) && tokenAllows(actor,tool.action,!readOnly(tool));
}
function content(value:unknown,tool?:string){
  const attachment=tool==='downloadIssueAttachment';
  const fullInstructions=tool==='getTaskcupProjectAgent' || tool==='getTaskcupAgentSession';
  let truncated=false;
  // Download pages have just bounded base64 and offsets; preserve every encoded byte.
  const data:unknown=attachment?value:JSON.parse(JSON.stringify(value??null,(key,item:unknown)=>{
    if(typeof item==='string' && item.length>8192 && !(fullInstructions && key==='instructions')){
      truncated=true;
      return item.slice(0,8192)+'… [truncated]';
    }
    return item;
  }));
  const structuredContent={data,truncated};
  return {content:[{type:'text',text:JSON.stringify(structuredContent)}],structuredContent};
}
function validationDetails(error:ZodError){
  return validationIssues(error).slice(0,32).map(issue=>{
    // Zod includes the rejected value in enum messages and echoes arbitrary keys.
    const message=issue.code==='invalid_enum_value'?'Expected one of '+(issue.options ?? []).join(', '):
      issue.code==='unrecognized_keys'?'Unexpected object fields':issue.message;
    return {path:issue.path,code:issue.code,message};
  });
}
function failure(error:unknown,tool:string){
  const status=error instanceof ZodError?400:statusOf(error);
  if(status>=500) Logger.error({status,tool,...errorDiagnostics(error)},'MCP');
  const details=error instanceof ZodError?validationDetails(error):undefined;
  const unavailable = error instanceof ApiError && status === 409 &&
    (error.getResponse() as {error?: {code?: string}}).error?.code === 'ISSUE_TRANSITION_UNAVAILABLE';
  const [code,message]=unavailable ? ['ISSUE_TRANSITION_UNAVAILABLE', 'The workflow transition is unavailable'] : ({
    400:['INVALID_INPUT','Invalid tool arguments'],401:['UNAUTHENTICATED','Sign in required'],
    403:['FORBIDDEN','Permission denied'],404:['NOT_FOUND','Resource not found'],
    409:['CONFLICT','Operation conflicts with the current state'],413:['PAYLOAD_TOO_LARGE','Input too large'],
    429:['RATE_LIMITED','Request budget exhausted'],503:['SERVICE_UNAVAILABLE','Operation unavailable'],
  } as Record<number,[string,string]>)[status]??(status>=500?['INTERNAL_ERROR','Internal server error']:['REQUEST_REJECTED','Request rejected']);
  // Validation outcomes of an operation the caller may perform explain what to change, as in REST.
  // Access failures keep the uniform bodies above so hidden and missing objects stay indistinguishable.
  const rejection=error instanceof ApiError && [400,409,422].includes(status)
    ? (error.getResponse() as {error:{code:string;message:string;details?:unknown}}).error : undefined;
  const payload=rejection
    ? {status,code:rejection.code,message:rejection.message,...(rejection.details!==undefined && {details:rejection.details})}
    : {status,code,message,...(details && {details})};
  return {isError:true,content:[{type:'text',text:details?JSON.stringify(payload):message}],structuredContent:{error:payload}};
}

@Injectable()
export class McpCatalog {
  private readonly definitions=new Map<string,ReturnType<typeof describe>>();
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,@Inject(McpSettingsService) private readonly settings:McpSettingsService,
    @Inject(MCP_TOOLS) private readonly tools:TaskcupTool[]){
    for(const tool of tools){
      if(this.definitions.has(tool.name)) throw Error('Duplicate MCP tool '+tool.name);
      this.definitions.set(tool.name,describe(tool.name,tool.description,tool.input,readOnly(tool),destructive(tool),tool.idempotent,tool.output));
    }
  }
  inventory(){return {items:this.tools.map(({name,group})=>({name,group})).sort((a,b)=>a.name.localeCompare(b.name,'en'))};}
  private async page(names:string[],after?:string){
    const {items,nextCursor}=await queryPage<{name:string}>(this.db,{sql:'SELECT unnest($1::text[]) COLLATE "C" AS name',values:[names]},
      {limit:12,cursor:after},{keys:[],id:{column:'name'}});
    return {names:items.map(i=>i.name),...(nextCursor?{nextCursor}:{})};
  }
  private read<T>(req:ActorRequest,settings:McpSettings,refresh:()=>Promise<McpSettings>,
    load:(current:McpSettings,afterWait:boolean)=>Promise<T>,work=0){
    if (!req.chargeReadQuota) return load(settings,false);
    return req.chargeReadQuota(async afterWait=>load(afterWait ? await refresh() : settings,afterWait),{work});
  }
  list(req:ActorRequest,settings:McpSettings,params:unknown,flat:boolean,refresh:()=>Promise<McpSettings>){
    return this.read(req,settings,refresh,async current=>{
      const available=this.tools.filter(t=>allowed(t,req.actor,current));
      const defs=flat?available.map(t=>this.definitions.get(t.name)!):
        [discovery,...executors.filter(e=>available.some(t=>executor(t)===e.name))];
      const page=await this.page(defs.map(d=>d.name),listParams.parse(params).cursor);
      return {tools:page.names.map(name=>defs.find(d=>d.name===name)!),...(page.nextCursor?{nextCursor:page.nextCursor}:{})};
    });
  }
  requireTool(req:ActorRequest,settings:McpSettings,name:string,requiredExecutor?:string):TaskcupTool{
    const tool=this.tools.find(candidate=>candidate.name===name);
    if(!tool || !settings.groups.includes(tool.group) || !matchingCredential(tool,req.actor) ||
      (requiredExecutor && executor(tool)!==requiredExecutor)) throw unavailable();
    const mutation=!readOnly(tool);
    if(tokenAllows(req.actor,tool.action,mutation)) return tool;

    const token=req.actor.token!;
    const [scope]=scopesForAction(tool.action,mutation);
    if(!scope || !tokenAllows({...req.actor,token:{...token,scopes:[scope]}},tool.action,mutation)) throw unavailable();
    req.res?.setHeader('WWW-Authenticate','Bearer error="insufficient_scope", scope="'+scope+
      '", resource_metadata="'+issuer()+'/.well-known/oauth-protected-resource/mcp"');
    throw new RpcError(-32000,'Additional authorization scope required',403);
  }
  async call(req:ActorRequest,settings:McpSettings,params:unknown,flat:boolean,refresh:()=>Promise<McpSettings>){
    const parsed=callParams.safeParse(params);
    if(!parsed.success) throw new RpcError(-32602,'Invalid request parameters',400,{details:validationDetails(parsed.error)});
    const call=parsed.data;
    let target=call.name;
    let input=call.arguments;
    try {
      if(!flat && target==='discover'){
        const {query,cursor}=discoverInput.parse(input);
        const terms=query.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[];
        const result=await this.read(req,settings,refresh,async current=>{
          const available=this.tools.filter(t=>allowed(t,req.actor,current));
          const names=available.filter(t=>!terms.length || terms.some(term=>(t.name+' '+t.description).toLowerCase().includes(term))).map(t=>t.name);
          const page=await this.page(names,cursor);
          return {tools:page.names.map(name=>({...this.definitions.get(name),execute:executor(available.find(t=>t.name===name)!)})),
            ...(page.nextCursor?{nextCursor:page.nextCursor}:{})};
        });
        await auditContext.run(await this.audit(req,'mcp.connect','discover'),()=>this.db.transaction(async()=>undefined));
        return content(result);
      }
      if(!flat){
        if(!executors.some(e=>e.name===call.name)) throw unavailable();
        const nested=executeInput.parse(input);
        target=nested.tool;
        input=nested.arguments;
      }
      const tool=this.requireTool(req,settings,target,flat?undefined:call.name);
      const result=readOnly(tool) ? await this.read(req,settings,refresh,(current,afterWait)=>{
        if (afterWait) this.requireTool(req,current,target,flat?undefined:call.name);
        return this.execute(req,tool,input);
      },pageReadWork(input.limit)) : await this.execute(req,tool,input);
      return content(result,tool.name);
    }catch(error){
      if(error instanceof RpcError) throw error;
      if(error instanceof ApiError && error.getStatus()===401){
        req.res?.setHeader('WWW-Authenticate',req.res.locals.mcpChallenge);
        throw error;
      }
      if(error instanceof ApiError && error.getStatus()===429 &&
        req.res?.getHeader('RateLimit-Reason')===pointsQuotaReason) throw error;
      // Only registered names are safe to include in server diagnostics.
      return failure(error,this.definitions.has(target)?target:'catalog');
    }
  }
  private async audit(req:ActorRequest,action:Action,operation:string){
    const actor=req.actor;
    return {actorId:actor.id,oauthClientId:actor.token!.oauthClientId,credentialId:actor.token!.id,via:'mcp' as const,
      projectId:null,objectId:null,action,ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent')),
      details:{method:'POST',route:'/mcp/'+operation}} satisfies NonNullable<ReturnType<typeof auditContext.getStore>>;
  }
  // Use only route parameters declared by this tool. An ignored extra argument must
  // never be able to attribute an operation to an unrelated project in the journal.
  private async auditTarget(client:PoolClient,tool:TaskcupTool,input:Record<string,unknown>){
    const ctx=auditContext.getStore()!;
    const fields=this.definitions.get(tool.name)!.inputSchema.properties;
    if(!fields || typeof fields!=='object') return;
    if(Object.hasOwn(fields,'projectId')){
      ctx.projectId=auditId(input.projectId);
      return;
    }
    if(Object.hasOwn(fields,'issueKey')){
      const {projectId,issueId}=await this.access.resolveScope(auditId(input.issueKey)?'issueId':'issueKey',input.issueKey,client);
      ctx.projectId=projectId;
      ctx.objectId=issueId??auditId(input.issueKey);
      return;
    }
    // Boards span projects. The journal records the board's location project after the service authorized the call.
    const board=Object.hasOwn(fields,'boardId') && auditId(input.boardId);
    if(board){
      const {rows:[row]}=await client.query<{project_id:string|null}>('SELECT project_id FROM boards WHERE id=$1',[board]);
      ctx.projectId=row?.project_id ?? null;
      ctx.objectId=board;
    }
  }
  private async execute(req:ActorRequest,tool:TaskcupTool,input:Record<string,unknown>){
    const original=req.actor;
    const context=await this.audit(req,tool.action,tool.name);
    if(readOnly(tool)){
      const actor=await policyActor(this.db.pool,original);
      const data=await tool.run(actor,input);
      // Read services may use a read-only snapshot. Journal the completed read independently.
      await auditContext.run(context,()=>this.db.transaction(async ({client})=>{
        await requireLiveMutationToken(client,original);
        const current=await this.settings.read(client);
        await checkClient(client,original,current,req.get('Origin'));
        if(!allowed(tool,original,current)) throw unavailable();
        const after=(await policyActor(client,original)).token!.pluginProjectIds;
        const before=actor.token!.pluginProjectIds;
        if(after && (!before || before.some(project=>!after.includes(project))))
          throw new ApiError(404,'NOT_FOUND','Resource not found');
        await this.auditTarget(client,tool,input);
        return data;
      }));
      return data;
    }
    const execute=(run:(actor:Actor,client:PoolClient)=>Promise<unknown>)=>auditContext.run(context,()=>this.db.transaction(async ({client})=>{
      // Project management can update roles and takes the exclusive permission lock itself.
      await this.access.lockPermissionChanges(client,tool.group==='manage'?'exclusive':'shared');
      const live=await this.access.authenticateBearer(req.get('Authorization')!,context.ip,mcpResource(),client);
      if(!live || live.token?.id!==original.token?.id) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      await requireLiveMutationToken(client,live);
      const current=await this.settings.read(client);
      await checkClient(client,live,current,req.get('Origin'));
      if(!allowed(tool,live,current)) throw unavailable();
      const scoped=await policyActor(client,live);
      await this.auditTarget(client,tool,input);
      return run(scoped,client);
    }));
    // Validate (and stage attachment bytes) before resolving any audit target.
    return tool.stage(input,execute);
  }
}
