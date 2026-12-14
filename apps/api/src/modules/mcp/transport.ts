import {Controller,Delete,Get,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {taskcupUnion,taskcupRecord,taskcupNumber,idSchema,tokenScopeSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {randomUUID} from 'node:crypto';
import {z,ZodError} from 'zod';
import {ApiError,Database,ReadOnly,Require,type ActorRequest} from '../../core';
import {chargeRead,FixedReadQuota,ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse,ApiBody,ApiQuery,ApiRequestHeaders,ApiResponse,ApiResponseMedia,ApiRootServer,ApiSecurity} from '../../core/api-schema';
import {checkClient,McpAdmission} from './admission';
import {McpCatalog,RpcError} from './catalog';
import {maxUploadBytes} from '../issues';
import {readMcpBody,rpcBodyLimit} from './request-body';
import {McpSettingsService} from './settings';

const modern='2026-07-28';
const legacy='2025-11-25';
const versions=[modern,legacy];
const serverInfo={name:'taskcup',version:'1.0'};
const capabilities={tools:{}};
const info=z.object({name:z.string().min(1).max(256),version:z.string().min(1).max(128)}).passthrough();
const initialize=z.object({protocolVersion:z.string().max(32),clientInfo:info,capabilities:taskcupRecord(z.string(),z.unknown())});
const envelope=z.object({jsonrpc:z.literal('2.0'),id:taskcupUnion([z.string().max(256),taskcupNumber().int().safe()]).optional(),
  method:z.string().min(1).max(128),params:taskcupRecord(z.string(),z.unknown()).optional()}).strict();
const responseBase=z.object({jsonrpc:z.literal('2.0'),id:taskcupUnion([z.string(),taskcupNumber(),z.null()])});
const rpcError=responseBase.extend({error:z.object({code:taskcupNumber().int(),message:z.string(),data:z.unknown().optional()})});
const rpcResult=taskcupUnion([responseBase.extend({result:taskcupRecord(z.string(),z.unknown())}),rpcError]);
const attachmentTool='uploadAttachmentToIssue';
const nestedUpload=z.object({name:z.literal('executeWrite'),arguments:z.object({tool:z.literal(attachmentTool)})});
const toolMode=z.object({tools:z.literal('all').optional(),upload:z.literal('attachment').optional()
  .describe('Use for large attachment calls on a legacy session or through executeWrite')});
const sessionHeaders={
  'Mcp-Session-Id':z.string().guid().describe('Session returned by legacy initialization').optional(),
  'MCP-Protocol-Version':z.enum([modern,legacy]).describe('Negotiated protocol revision').optional(),
};
const meta=z.object({'io.modelcontextprotocol/protocolVersion':z.string().max(32),
  'io.modelcontextprotocol/clientInfo':info.optional(),'io.modelcontextprotocol/clientCapabilities':taskcupRecord(z.string(),z.unknown())}).passthrough();
function unsupported(requested:string){
  return new RpcError(-32022,'Unsupported protocol version',400,{supported:versions,requested:requested.slice(0,32)});
}
function mirroredName(req:ActorRequest){
  const header=req.get('Mcp-Name');
  const encoded=header?.match(/^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/);
  if(!encoded) return header;
  const bytes=Buffer.from(encoded[1]!,'base64');
  return bytes.toString('base64')===encoded[1]?bytes.toString('utf8'):undefined;
}
function checkHeaders(req:ActorRequest,method:string,params:Record<string,unknown>,metadata:unknown){
  const mismatch=()=>new RpcError(-32020,'Request metadata headers do not match');
  const version=req.get('MCP-Protocol-Version');
  const fields=meta.safeParse(metadata);
  if(!fields.success || fields.data['io.modelcontextprotocol/protocolVersion']!==version || req.get('Mcp-Method')!==method)
    throw mismatch();
  if(version!==modern) throw unsupported(version);
  if(method==='tools/call'){
    const name=mirroredName(req);
    if(!name || name!==params.name) throw mismatch();
  }
}

@ApiRootServer() @ApiSecurity({bearerAuth:[]},...tokenScopeSchema.options.map(scope=>({oauth2:[scope]})))
@Controller('mcp') @Require('mcp.connect')
export class McpTransport {
  constructor(@Inject(Database) private readonly db:Database,@Inject(McpSettingsService) private readonly settings:McpSettingsService,
    @Inject(McpCatalog) private readonly tools:McpCatalog,@Inject(McpAdmission) private readonly admission:McpAdmission){}
  private async refreshSettings(req:ActorRequest){
    await this.admission.refresh(req);
    const settings=await this.settings.read();
    await checkClient(this.db.pool,req.actor,settings,req.get('Origin'));
    return settings;
  }
  private async openSession(req:ActorRequest){
    const token=req.actor.token!;
    const credential=token.oauthGrantId??token.id;
    const session=randomUUID();
    await this.db.transaction(async ({client})=>{
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mcp/session/' || $1,0))",[credential]);
      await client.query(`INSERT INTO mcp_sessions(id,owner_id,credential,version,expires_at)
        VALUES($1,$2,$3,$4,statement_timestamp()+interval '1 day')`,[session,req.actor.id,credential,legacy]);
      await client.query(`DELETE FROM mcp_sessions WHERE owner_id=$1 AND credential=$2 AND id NOT IN(
        SELECT id FROM mcp_sessions WHERE owner_id=$1 AND credential=$2 ORDER BY expires_at DESC,id DESC LIMIT 20)`,[req.actor.id,credential]);
    });
    return session;
  }
  private async session(req:ActorRequest,remove=false){
    const session=req.get('Mcp-Session-Id');
    if(!session) throw new RpcError(-32000,'Mcp-Session-Id is required');
    if(!idSchema.safeParse(session).success) throw new RpcError(-32001,'Session not found',404);
    const token=req.actor.token!;
    const version=req.get('MCP-Protocol-Version');
    if(version!==legacy) throw unsupported(version??'');
    const where=' WHERE id=$1 AND owner_id=$2 AND credential=$3 AND version=$4 AND expires_at>statement_timestamp()';
    const {rowCount}=await this.db.pool.query((remove?'DELETE FROM mcp_sessions':'SELECT FROM mcp_sessions')+where,
      [session,req.actor.id,token.oauthGrantId??token.id,version]);
    if(!rowCount) throw new RpcError(-32001,'Session not found',404);
  }
  @Get() @ReadOnly() @HttpCode(405) @ApiResponse(z.object({}))
  @FixedReadQuota('The standalone MCP stream is unavailable and has no body')
  async stream(@Req() req:ActorRequest,@Res() res:Response){
    await this.admission.admit(req);
    res.set('Allow','POST, DELETE').status(405).end();
  }
  @Delete() @ReadOnly() @HttpCode(204) @ApiRequestHeaders(sessionHeaders) @ApiAdditionalResponse(401,403,404,405)
  @FixedReadQuota('Closing an MCP session returns no data body')
  async close(@Req() req:ActorRequest,@Res() res:Response){
    await this.admission.admit(req);
    if(req.get('MCP-Protocol-Version')===modern){res.set('Allow','POST').status(405).end();return;}
    try{
      await this.session(req,true);
      res.status(204).end();
    }catch(error){this.reject(res,null,error);}
  }
  @Post() @ReadOnly() @ManualReadQuota() @HttpCode(200) @ApiResponse(rpcResult) @ApiAdditionalResponse(202,{status:400,schema:rpcError},401,403,{status:404,schema:rpcError},406,408,413,415,429)
  @ApiResponseMedia({'text/event-stream':z.string().describe('SSE message event carrying the JSON-RPC response')})
  @ApiRequestHeaders({...sessionHeaders,'Mcp-Method':z.string().describe('Mirrors method on a modern request').optional(),
    'Mcp-Name':z.string().describe('Mirrors the tool name on a modern tools/call').optional()})
  async post(@Req() req:ActorRequest,@Res() res:Response,@ApiBody(envelope) _body:unknown,@ApiQuery(toolMode) mode:unknown){
    const initial=await this.admission.admit(req);
    let lease:string|undefined;
    let id:string|number|null=null;
    try{
      if(!req.is('application/json')) throw new RpcError(-32600,'Content-Type must be application/json',415);
      const {tools,upload}=toolMode.parse(mode);
      const flat=tools==='all';
      const headerVersion=req.get('MCP-Protocol-Version');
      const announced=headerVersion===modern && req.get('Mcp-Method')==='tools/call'?mirroredName(req):undefined;
      const attachment=!!upload || (flat && announced===attachmentTool);
      if(attachment){
        if(headerVersion===modern){
          if(announced!==(flat?attachmentTool:'executeWrite')) throw new RpcError(-32020,'Invalid attachment metadata');
        }else await this.session(req);
        this.tools.requireTool(req,initial,attachmentTool);
        const slot=await this.admission.reserveUpload(req);
        lease=slot.id;
        if(slot.waited) this.tools.requireTool(req,await this.refreshSettings(req),attachmentTool);
      }
      const limit=attachment?4*Math.ceil(maxUploadBytes()/3)+65536:rpcBodyLimit;
      const message=envelope.safeParse(await readMcpBody(req,limit));
      if(!message.success) throw new RpcError(-32600,'Invalid JSON-RPC request');
      // The body can arrive slowly. Revalidate credentials and site policy after the last byte.
      const settings=await this.refreshSettings(req);
      id=message.data.id??null;
      const types=(req.get('Accept')??'').split(',').map(item=>item.trim().split(';')[0]?.toLowerCase());
      if(!types.includes('application/json') || !types.includes('text/event-stream'))
        throw new RpcError(-32600,'Accept must include application/json and text/event-stream',406);
      const {method}=message.data;
      const {_meta,...params}=message.data.params??{};
      if(attachment){
        const matches=flat?params.name===attachmentTool:nestedUpload.safeParse(params).success;
        if(method!=='tools/call' || !matches) throw new RpcError(-32020,'Attachment upload required');
      }
      const isModern=headerVersion===modern || method==='server/discover' || (typeof _meta==='object' && _meta!==null && 'io.modelcontextprotocol/protocolVersion' in _meta);
      let result:Record<string,unknown>;
      if(isModern) checkHeaders(req,method,params,_meta);
      if(method==='initialize' && !isModern){
        if(id===null || req.get('Mcp-Session-Id')) throw new RpcError(-32600,'Invalid initialization');
        initialize.parse(params);
        const session=await this.openSession(req);
        res.set('Mcp-Session-Id',session);
        result={serverInfo,capabilities,protocolVersion:legacy};
      }else{
        if(!isModern) await this.session(req);
        if(id===null){
          if(!method.startsWith('notifications/')) throw new RpcError(-32600,'Request id required');
          res.status(202).end();
          return;
        }
        if(isModern && method==='server/discover') result=await chargeRead(req,async afterWait=>{
          if (afterWait) await this.refreshSettings(req);
          return {supportedVersions:versions,capabilities,ttlMs:0,cacheScope:'private'};
        });
        else if(!isModern && method==='ping') result={};
        else if(method==='tools/list') result=await this.tools.list(req,settings,params,flat,()=>this.refreshSettings(req));
        else if(method==='tools/call') result=await this.tools.call(req,settings,params,flat,()=>this.refreshSettings(req));
        else throw new RpcError(-32601,'Method not found',isModern?404:200);
      }
      if(isModern) result={...result,...(method==='tools/list'?{ttlMs:0,cacheScope:'private'}:{}),resultType:'complete',_meta:{'io.modelcontextprotocol/serverInfo':serverInfo}};
      const frame={jsonrpc:'2.0',id,result};
      res.set('MCP-Protocol-Version',isModern?modern:legacy);
      if(req.accepts(['application/json','text/event-stream'])==='text/event-stream')
        res.status(200).set('X-Accel-Buffering','no').type('text/event-stream').end('event: message\ndata: '+JSON.stringify(frame)+'\n\n');
      else res.status(200).json(frame);
    }catch(error){
      if(!req.complete) res.set('Connection','close');
      this.reject(res,id,error);
    }finally{
      if(lease) await this.admission.releaseUpload(lease);
    }
  }
  private reject(res:Response,id:string|number|null,error:unknown){
    const failure=error instanceof RpcError?error:error instanceof ZodError || (error instanceof ApiError && error.getStatus()===400)?
      new RpcError(-32602,'Invalid request parameters'):null;
    if(!failure) throw error;
    res.status(failure.status).json({jsonrpc:'2.0',id,error:{code:failure.code,message:failure.message,...(failure.data?{data:failure.data}:{})}});
  }
}
