import {Controller,Get,Header,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {createHmac,randomBytes} from 'node:crypto';
import type {Response} from 'express';
import {z} from 'zod';
import {
  idSchema,pageResultSchema,pluginModuleTitle,type AppLocale,pageSchema,pluginCatalogItemSchema,pluginFrameQuerySchema,pluginKeySchema,pluginModuleListSchema,
  pluginRemoteInputSchema,pluginRemoteTicketSchema,pluginRemoteVerifySchema,
  pluginUiModificationListSchema,pluginUiModificationQuerySchema,resolvedPluginModuleSchema,
  type PluginUiModification,type ResolvedPluginModule,
} from '@taskcup/shared';
import {AccessService,ApiError,Database,notFound,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiBody,ApiMediaType,ApiParam,ApiQuery,ApiRequestHeaders,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {invocablePluginActions,requirePluginModule,visiblePluginInstallations,visiblePluginModules,type ModuleRow} from '../../core/plugin-context';
import {pluginSigningKey} from '../../core/plugin-signing';
import {issuePluginGrant,readPluginGrant} from '../../core/plugin-grant';
import {currentQueuedActor} from '../../core/queued-actor';
import {SecretStore} from '../secrets';
import {pluginAssetBase} from './archives';
import {signingRef} from './service';
import {pluginServiceOrigin} from './origin';
import {issueRemoteReceipt,readRemoteReceipt} from './remote-receipt';

function contextToken(installationId:string,key:string,sub:string,secret:string,locale:AppLocale,claims:object={},lifetime=240) {
  const iat=Math.floor(Date.now()/1000);
  const encode=(value:object)=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned=encode({alg:'HS256',typ:'JWT'})+'.'+encode({iss:'taskcup',aud:key,sub,iat,exp:iat+lifetime,installationId,locale,...claims});
  return unsigned+'.'+createHmac('sha256',pluginSigningKey(secret,'context')).update(unsigned).digest('base64url');
}

// The relay is trusted, static host code. Each opaque child has one parent and one assigned content frame.
const relay=`const child=document.querySelector('iframe');
addEventListener('message',event=>{
  if(event.source===child.contentWindow) parent.postMessage(event.data,'*');
  else if(event.source===parent) child.contentWindow?.postMessage(event.data,'*');
});
if(child.dataset.static==='true') child.addEventListener('load',()=>parent.postMessage({type:'frameLoaded'},'*'),{once:true});
child.src=child.dataset.src;`;
function escapeHtml(value:string) {
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}

@Controller('plugins')
@Require('plugins.view')
export class PluginFrames {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  @Get('catalog') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(pluginCatalogItemSchema))
  catalog(@Req() req:ActorRequest,@ApiQuery(pageSchema) raw:unknown) {
    const source=visiblePluginInstallations(this.access,req.actor);
    const locale = '$' + (source.values.length + 1) + '::text';
    return queryPage(this.db,{
      values:[...source.values, req.actor.language ?? 'en'],
      sql:`SELECT p.key,p.manifest->>'name' AS name,
        coalesce(p.manifest->'descriptions'->>(${locale}),
          jsonb_build_object('ru', p.manifest->>'descriptionRu')->>(${locale}), p.manifest->>'description') AS description,
        p.manifest->>'version' AS version ${source.sql}`,
    },parse(pageSchema,raw),{keys:[{column:'name'}],id:{column:'key'}});
  }

  @Get('ui-modifications') @Header('Cache-Control','no-store') @ApiResponse(pluginUiModificationListSchema)
  async modifications(@Req() req:ActorRequest,@ApiQuery(pluginUiModificationQuerySchema) raw:unknown) {
    const {view,projectId,issueId,issueTypeId}=parse(pluginUiModificationQuerySchema,raw);
    type TypeScope = {type_id:string;catalogue_id:string|null};
    let type:TypeScope|undefined;
    if (issueId) {
      const visible=this.access.visibleIssues(req.actor);
      const n=visible.values.length;
      const issue=await this.db.pool.query<TypeScope>(`SELECT i.type_id,t.catalogue_id
        FROM (${visible.sql}) v JOIN issues i ON i.id=v.id JOIN issue_types t ON t.id=i.type_id
        WHERE i.id=$${n+1} AND i.project_id=$${n+2} AND i.type_id=$${n+3} AND i.archived_at IS NULL`,
      [...visible.values,issueId,projectId,issueTypeId]);
      type=issue.rows[0];
      if (!type) throw notFound();
      const scope={projectId,issueId};
      const allowed=view==='transition'?await this.access.can(req.actor,'issue.transition',scope)
        : await this.access.can(req.actor,'issue.edit',scope) || await this.access.can(req.actor,'issue.assign',scope);
      if (!allowed) throw notFound();
    } else {
      if (!await this.access.can(req.actor,'issue.create',{projectId})) {
        if (!await this.access.can(req.actor,'project.view',{projectId})) throw notFound();
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      }
      const result=await this.db.pool.query<TypeScope>(`
        SELECT id AS type_id,catalogue_id FROM issue_types WHERE project_id=$1 AND available AND (id=$2 OR catalogue_id=$2)`,
      [projectId,issueTypeId]);
      type=result.rows[0];
      if (!type) throw notFound();
    }
    const source=visiblePluginInstallations(this.access,req.actor,projectId);
    const n=source.values.length;
    const {rows}=await this.db.pool.query<{rule:PluginUiModification}>(`
      SELECT rule FROM (SELECT p.* ${source.sql}) p
      CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'uiModifications') rule
      WHERE rule->'views' ? $${n+1}::text
        AND (NOT rule ? 'projectId' OR lower(rule->>'projectId')=$${n}::uuid::text)
        AND (NOT rule ? 'issueTypeId' OR lower(rule->>'issueTypeId')=ANY($${n+2}::text[]))
        AND (rule->>'field' IN ('title','description','assigneeId','priorityId','labels','dueDate','resolutionId') OR EXISTS (
          SELECT FROM customfield_definitions d WHERE d.id::text=rule->>'field'
          AND d.plugin_type->>'pluginKey'=p.key AND customfield_visible(d,$${n}::uuid,$${n+3}::uuid)))
        AND (NOT rule ? 'when' OR rule#>>'{when,field}' IN ('title','description','assigneeId','priorityId','labels','dueDate','resolutionId')
          OR EXISTS (SELECT FROM customfield_definitions d WHERE d.id::text=rule#>>'{when,field}'
            AND d.plugin_type->>'pluginKey'=p.key AND customfield_visible(d,$${n}::uuid,$${n+3}::uuid)))
      ORDER BY p.key,rule->>'key'`,[...source.values,view,[type.type_id,type.catalogue_id].filter(Boolean),type.type_id]);
    return rows.map(({rule})=>rule);
  }

  @ApiResponse(pageResultSchema(resolvedPluginModuleSchema))
  @Get('modules') @Header('Cache-Control','no-store')
  async modules(@Req() req:ActorRequest,@ApiQuery(pluginModuleListSchema) query:unknown) {
    const {limit,cursor,includeIssueSlots,...context}=parse(pluginModuleListSchema,query);
    const page=await queryPage<ModuleRow>(this.db,await visiblePluginModules(this.db,this.access,req.actor,context,Boolean(includeIssueSlots)),{limit,cursor},
      {keys:[{column:'pluginKey'}],id:{column:'key'}});
    const acting=[...new Set(page.items.filter(row=>row.module.uiActions).map(row=>row.installationId))];
    const invocable=acting.length ? await invocablePluginActions(this.db,this.access,req.actor,context,acting) : new Set<string>();
    const items=await Promise.all(page.items.map(async (row):Promise<ResolvedPluginModule|undefined>=>{
      const slot=row.module.slot;
      const fullContext={...context,slot};
      const params=new URLSearchParams(fullContext);
      const item={version:row.manifest.version,installationId:row.installationId,pluginKey:row.pluginKey,key:row.key,
        title:row.module.title,slot,environment:row.environment,
        ...(row.module.link && {link:row.module.link}),
        url:'/api/plugins/frames/'+row.installationId+'/'+row.key+'?'+params+'&version='+encodeURIComponent(row.manifest.version)};
      if (row.module.ui) return {...item,bridgeGrant:'',ui:row.module.ui,
        ...(row.module.uiData ? {uiHasData:true as const} : {}),
        ...(row.module.uiActions && !invocable.has(row.installationId) ? {uiCanInvoke:false as const} : {})};
      const bridgeGrant=await issuePluginGrant(this.db,req.actor,row.installationId,row.key,row.manifest.version,fullContext);
      if (row.manifest.kind==='static') return {...item,bridgeGrant,staticRelay:true};
      const secret=await this.secrets.read(this.db.pool,signingRef(row.installationId));
      if (!secret) return;
      return {...item,bridgeGrant,externalOrigin:new URL(row.manifest.baseUrl).origin,contextToken:contextToken(row.installationId,row.manifest.key,req.actor.id,secret,req.actor.language ?? 'en')};
    }));
    return {items:items.filter(item=>item!==undefined),nextCursor:page.nextCursor};
  }

  @Post('remote/verify') @Require('plugins.remote.verify') @HttpCode(204)
  async verify(@Req() req:ActorRequest,@ApiBody(pluginRemoteVerifySchema) body:unknown) {
    const {receipt,permission}=parse(pluginRemoteVerifySchema,body);
    const credential=req.actor.token;
    if (!credential?.serviceAccount || !credential.pluginInstallationId) throw notFound();
    const claims=await readRemoteReceipt(this.db,receipt,credential.pluginInstallationId);
    if (!claims?.context.projectId || !claims.permissions.includes(permission)) throw notFound();
    const actor=await currentQueuedActor(this.db.pool,claims.actorId,claims.context.projectId,
      {sessionId:claims.sessionId,tokenId:null,delegated:false,scopedProjects:null});
    if (!actor || !await this.access.can(actor,permission,claims.context,undefined,'write')) throw notFound();
    await requirePluginModule(this.db,this.access,actor,claims.context,claims.installationId,claims.moduleKey,claims.version);
  }

  @Post('remote/:installation') @HttpCode(200) @Header('Cache-Control','no-store') @UnscopedParams('installation')
  @ApiRequestHeaders({'X-Taskcup-Plugin-Grant':z.string().min(1).max(2048)})
  @ApiResponse(pluginRemoteTicketSchema)
  async remote(@Req() req:ActorRequest,@ApiParam('installation',idSchema) installation:string,@ApiBody(pluginRemoteInputSchema) body:unknown) {
    const id=parse(idSchema,installation);
    const {operation}=parse(pluginRemoteInputSchema,body);
    const grant=req.get('x-taskcup-plugin-grant');
    const {context,moduleKey,version}=await readPluginGrant(this.db,req.actor,id,grant);
    const row=await requirePluginModule(this.db,this.access,req.actor,context,id,moduleKey,version);
    if (row.manifest.kind!=='remote') throw notFound();
    if (context.slot==='admin.page') await this.access.verifyAdminAction(req.actor,'plugins.manage');
    const viewer=await this.access.authenticatePlugin(req.get('cookie'),id,grant,false);
    if (!viewer) throw notFound();
    const actions=context.issueId ? ['issue.edit','issue.comment'] as const
      : context.projectId ? ['project.members.manage','releases.manage'] as const : [];
    const access=await Promise.all(actions.map(action=>this.access.can(viewer,action,context,undefined,'write')));
    const permissions=actions.filter((_,i)=>access[i]);
    const secret=await this.secrets.read(this.db.pool,signingRef(id));
    if (!secret) throw notFound();
    const url=new URL('/bridge/'+operation,pluginServiceOrigin(row.manifest.baseUrl)).href;
    const receipt=permissions.length ? await issueRemoteReceipt(this.db,{actorId:req.actor.id,sessionId:req.actor.sessionId,
      installationId:id,version,moduleKey,context,permissions}) : undefined;
    return {url,token:contextToken(id,row.manifest.key,req.actor.id,secret,req.actor.language ?? 'en',{kind:'bridge',...context,permissions,operation,receipt},30)};
  }

  @Get('frames/:installation/:moduleKey') @ApiMediaType('text/html') @UnscopedParams('installation','moduleKey')
  @FixedReadQuota('One HTML relay for the requested plugin module')
  async frame(@Req() req:ActorRequest,@ApiParam('installation',idSchema) id:string,
    @ApiParam('moduleKey',pluginKeySchema) key:string,@ApiQuery(pluginFrameQuerySchema) query:unknown,@Res() res:Response) {
    parse(idSchema,id); parse(pluginKeySchema,key);
    const {version,...context}=parse(pluginFrameQuerySchema,query);
    const row=await requirePluginModule(this.db,this.access,req.actor,context,id,key,version);
    const path=row.module.url;
    if (!path) throw notFound();
    const url=row.manifest.kind==='static' ? pluginAssetBase(id)+path.slice(1) : new URL(path,row.manifest.baseUrl).href;
    const locale = req.actor.language ?? 'en';
    const title = pluginModuleTitle(row.module.title, locale);
    const nonce=randomBytes(18).toString('base64');
    const relaySandbox='allow-scripts allow-forms allow-popups'+(row.manifest.kind==='static'?' allow-same-origin':'');
    res.set({
      'Content-Security-Policy':"default-src 'none'; frame-src "+url+"; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox "+relaySandbox,
      'Referrer-Policy':'no-referrer','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    }).type('html').send('<!doctype html><html lang="'+locale+'"><meta charset="utf-8"><style nonce="'+nonce+'">html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block}</style>'+
      '<iframe sandbox="allow-scripts allow-forms allow-popups" credentialless referrerpolicy="no-referrer" title="'+escapeHtml(title)+'" data-static="'+(row.manifest.kind==='static')+'" data-src="'+escapeHtml(url)+'"></iframe>'+
      '<script nonce="'+nonce+'">'+relay+'</script></html>');
  }
}
