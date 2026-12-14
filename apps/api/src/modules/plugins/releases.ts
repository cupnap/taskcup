import { Controller, Get, Inject, Injectable, Logger, Patch, Req, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pluginKeySchema, pluginUpdateSettingsPatchSchema, pluginUpdateSettingsSchema, type PluginEnvironment, type PluginManifest } from '@taskcup/shared';
import { AccessService, ApiError, notFound, parse, Require, UnscopedParams, wakeWorkOnCommit, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiResponse } from '../../core/api-schema';
import { auditContext } from '../../core/audit';
import { BackgroundPoll } from '../../core/background-poll';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { claimFairOwner } from '../../core/fair-queue';
import { WebhookSubscriptions } from '../webhooks';
import { downloadArchive, persistArchive, readArchive } from './archives';
import { pluginServiceOrigin, validateSourceKey } from './origin';
import { lockKey, PluginService, pluginReleaseWork } from './service';

type Source={id:string;actor_id:string;url:string;public_key:string;revision:number;enabled:boolean;
  last_checked_at:Date|null;error_code:string|null};
const checkMs=2000;
const eligible=`owner.enabled AND EXISTS (SELECT FROM plugin_installations p WHERE p.id=owner.id AND p.enabled
  AND NOT EXISTS (SELECT FROM plugin_operations o WHERE o.key=p.key AND o.status='pending'))`;
const missingSourceSettings=()=>new ApiError(400,'PLUGIN_UPDATE_SOURCE_UNSET','Set an update source while installing a verified archive');
const pinnedSource=()=>new ApiError(409,'PLUGIN_UPDATE_SOURCE_PINNED','Set a new source by manually installing a new verified archive');
const staleSettings=()=>new ApiError(409,'PLUGIN_CHANGED','Plugin or update source settings changed');

function summary(source?:Source) {
  return {
    url:source?.url??null,publicKeyFingerprint:source?createHash('sha256').update(Buffer.from(source.public_key,'base64url')).digest('hex'):null,
    enabled:source?.enabled??false,revision:source?.revision??0,errorCode:source?.error_code??null,
    lastCheckedAt:source?.last_checked_at?.toISOString()??null,
  };
}

@Controller('admin/plugins')
@Require('plugins.manage')
export class PluginReleaseAdmin {
  constructor(@Inject(PluginService) private readonly plugins:PluginService) {}

  @Get(':pluginKey/updates') @UnscopedParams('pluginKey') @ApiResponse(pluginUpdateSettingsSchema)
  async settings(@ApiParam('pluginKey',pluginKeySchema) raw:string) {
    const key=parse(pluginKeySchema,raw);
    const {rows:[row]}=await this.plugins.db.pool.query<Source>(
      'SELECT s.* FROM plugin_installations p LEFT JOIN plugin_update_sources s ON s.id=p.id WHERE p.key=$1',[key]);
    if (!row) throw notFound();
    return summary(row.id?row:undefined);
  }

  @Patch(':pluginKey/updates') @UnscopedParams('pluginKey') @ApiResponse(pluginUpdateSettingsSchema)
  configure(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) raw:string,@ApiBody(pluginUpdateSettingsPatchSchema) body:unknown) {
    const key=parse(pluginKeySchema,raw), data=parse(pluginUpdateSettingsPatchSchema,body);
    if (data.url) pluginServiceOrigin(data.url);
    if (data.publicKey) validateSourceKey(data.publicKey);
    return this.plugins.db.transaction(async ({client})=>{
      await lockKey(client,key);
      const {rows:[app]}=await client.query<{id:string;version:string}>(
        "SELECT id,manifest->>'version' AS version FROM plugin_installations WHERE key=$1 FOR UPDATE",[key]);
      if (!app) throw notFound();
      const {rows:[old]}=await client.query<Source>('SELECT * FROM plugin_update_sources WHERE id=$1',[app.id]);
      if (app.version!==data.expectedVersion || (old?.revision??0)!==data.revision) throw staleSettings();
      if (!old) throw missingSourceSettings();
      if ((data.url && data.url!==old.url) || (data.publicKey && data.publicKey!==old.public_key)) throw pinnedSource();
      const {rows:[updated]}=await client.query<Source>(`
        UPDATE plugin_update_sources SET actor_id=$2,enabled=$3,revision=revision+1,
          next_check_at=clock_timestamp(),last_checked_at=NULL,error_code=NULL WHERE id=$1 RETURNING *`,
        [app.id,req.actor.id,data.enabled]);
      wakeWorkOnCommit(client,pluginReleaseWork);
      const audit=auditContext.getStore();
      if (audit) audit.objectId=app.id;
      return summary(updated);
    });
  }
}

function newerStable(candidate:string,current:string) {
  if (candidate.includes('-')) return false;
  const old=current.split('-',1)[0]!.split('.');
  const next=candidate.split('.');
  for (let index=0;index<3;index++) {
    const left=BigInt(next[index]!),right=BigInt(old[index]!);
    if (left!==right) return left>right;
  }
  return current.includes('-');
}

function declarationsCovered<T>(current:readonly T[]|undefined,next:readonly T[]|undefined) {
  return (next??[]).every(entry=>current?.some(approved=>isDeepStrictEqual(approved,entry)));
}
function canUpdate(current:PluginManifest,next:PluginManifest) {
  return current.key===next.key && current.kind===next.kind &&
    (!next.dataAccess || current.dataAccess===next.dataAccess) &&
    next.scopes.every(scope=>current.scopes.includes(scope)) &&
    next.events.every(event=>current.events.includes(event)) &&
    next.modules.every(module=>current.modules.some(old=>old.key===module.key && old.slot===module.slot &&
      isDeepStrictEqual(old.condition,module.condition) && isDeepStrictEqual(old.link,module.link) && isDeepStrictEqual(old.uiData,module.uiData) &&
      isDeepStrictEqual(old.uiActions,module.uiActions))) &&
    declarationsCovered(current.uiModifications,next.uiModifications) && declarationsCovered(current.entities,next.entities) &&
    declarationsCovered(current.fieldTypes,next.fieldTypes) && declarationsCovered(current.queryFunctions,next.queryFunctions) &&
    (next.kind!=='remote' || current.kind==='remote' &&
      (!next.process || isDeepStrictEqual(current.process,next.process)) &&
      (!next.objectStore || isDeepStrictEqual(current.objectStore,next.objectStore)) &&
      (!next.sqlStore || isDeepStrictEqual(current.sqlStore,next.sqlStore)) &&
      (!next.triggers || isDeepStrictEqual(current.triggers,next.triggers)));
}

function signatureValid(key:string,digest:string,raw:unknown) {
  if (typeof raw!=='string' || !/^[A-Za-z0-9_-]{86}$/.test(raw)) return false;
  const spki=Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(key,'base64url')]);
  const publicKey=createPublicKey({key:spki,format:'der',type:'spki'});
  return verify(null,Buffer.from('taskcup.plugin.archive.v1:'+digest),publicKey,Buffer.from(raw,'base64url'));
}

@Injectable()
export class PluginReleaseWorker implements OnApplicationBootstrap,OnModuleDestroy {
  private readonly stop=new AbortController();
  private readonly diagnostic:ReturnType<DiagnosticJobs['register']>;
  private readonly poll:BackgroundPoll;
  private unwatch?:()=>void;
  constructor(@Inject(PluginService) private readonly plugins:PluginService,@Inject(AccessService) private readonly access:AccessService,
    @Inject(WebhookSubscriptions) private readonly actors:WebhookSubscriptions,@Inject(DiagnosticJobs) jobs:DiagnosticJobs) {
    this.diagnostic=jobs.register(pluginReleaseWork);
    this.poll = new BackgroundPoll(() => this.tick(), {
      idle:{initialMs:checkMs,maxMs:5000},
      diagnostic:this.diagnostic,
      onError:() => {
        if (!this.stop.signal.aborted) Logger.warn('Plugin release check interrupted','Plugins');
        return checkMs;
      },
    });
  }
  onApplicationBootstrap() {
    this.unwatch = this.plugins.db.onWork(pluginReleaseWork,() => this.poll.wake());
    this.poll.start(checkMs);
  }
  async onModuleDestroy() {
    this.stop.abort();
    this.unwatch?.();
    await this.poll.stop();
    this.diagnostic.remove();
  }
  private async tick() {
    const started = performance.now();
    const {rows:[next]} = await this.plugins.db.pool.query<{waitMs:number}>(`
      SELECT ceil((extract(epoch FROM owner.next_check_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM plugin_update_sources owner WHERE ${eligible} ORDER BY owner.next_check_at,owner.id LIMIT 1`);
    if (!next) return 'idle' as const;
    if (next.waitMs>0) return {idleUntil:next.waitMs};
    if (!this.stop.signal.aborted) await this.check();
    return Math.max(0,checkMs-(performance.now()-started));
  }
  private claim() {
    return this.plugins.db.transaction(async ({client})=>{
      const source=await claimFairOwner<Source>(client,{table:'plugin_update_sources',lastServed:'last_checked_at',
        ready:`${eligible} AND owner.next_check_at<=statement_timestamp()`});
      if (!source) return;
      await client.query("UPDATE plugin_update_sources SET next_check_at=clock_timestamp()+interval '1 hour' WHERE id=$1",[source.id]);
      return source;
    });
  }
  private async check() {
    const source=await this.claim();
    if (!source) return;
    let error:string|null;
    try {error=await this.install(source);}
    catch (failure) {
      error=failure instanceof ApiError && failure.getStatus()===413?'PLUGIN_ARCHIVE_LIMIT':'PLUGIN_RELEASE_UNAVAILABLE';
    }
    if (!this.stop.signal.aborted) await this.plugins.db.pool.query(
      'UPDATE plugin_update_sources SET last_checked_at=clock_timestamp(),error_code=$3 WHERE id=$1 AND revision=$2',
      [source.id,source.revision,error]);
  }
  private async install(source:Source):Promise<string|null> {
    const actor=await this.actors.loadActor(this.plugins.db.pool,source.actor_id);
    if (!actor || !await this.access.can(actor,'plugins.manage')) return 'PLUGIN_RELEASE_ACTOR';
    const {rows:[current]}=await this.plugins.db.pool.query<{manifest:PluginManifest;project_ids:string[]|null;environment:PluginEnvironment}>(
      'SELECT manifest,project_ids,environment FROM plugin_installations WHERE id=$1 AND enabled',[source.id]);
    if (!current) return null;
    pluginServiceOrigin(source.url);
    const archive=await downloadArchive(this.plugins.db,source.url,this.stop.signal);
    const sha256=createHash('sha256').update(archive.body).digest('hex');
    if (!signatureValid(source.public_key,sha256,archive.headers['x-taskcup-plugin-signature'])) return 'PLUGIN_RELEASE_SIGNATURE';
    const candidate=await readArchive(archive.body,sha256);
    const manifest=candidate.manifest;
    if (!manifest || !canUpdate(current.manifest,manifest)) return 'PLUGIN_RELEASE_CONSENT';
    if (!newerStable(manifest.version,current.manifest.version)) return null;
    const release=await persistArchive(this.plugins.db,actor.id,candidate);
    await this.plugins.submit(actor,{manifest,archiveId:release.archiveId,sha256,environment:current.environment,
      projectIds:current.project_ids??undefined,expectedVersion:current.manifest.version},source);
    return null;
  }
}
