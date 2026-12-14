import { Controller, Get, Inject, Injectable, Param, Patch, Post, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import { idSchema, pluginArchiveHardLimit, pluginArchiveLimitsSchema, pluginArchiveUploadSchema, pluginArchiveUrlSchema,
  pluginManifestSchema, type Actor, type PluginArchiveLimits, type PluginManifest } from '@taskcup/shared';
import type { Request, Response } from 'express';
import { isIPv4 } from 'node:net';
import type { PoolClient } from 'pg';
import { ApiError, Database, notFound, parse, Public, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiMediaType, ApiResponse, ApiUpload } from '../../core/api-schema';
import { siteOutbound } from '../../core/outbound';
import { Retention } from '../../core/retention';
import { requireLiveMutationToken } from '../../core/token-admission';
import { assetPathPattern, inspectArchive } from './archive-zip';

const invalidManifest=()=>new ApiError(400,'PLUGIN_MANIFEST','Provide a valid manifest.json inside the archive');
const checksumMismatch=()=>new ApiError(400,'PLUGIN_ARCHIVE_CHECKSUM','The archive hash or manifest changed');
const tooLarge=()=>new ApiError(413,'PLUGIN_ARCHIVE_LIMIT','The archive exceeds the configured size limit');
const limitColumns=`revision,archive_bytes AS "archiveBytes",staged_per_owner AS "stagedPerOwner"`;

async function archiveLimits(client:Pick<PoolClient,'query'>,lock=false) {
  const {rows:[limits]}=await client.query<PluginArchiveLimits>(
    'SELECT '+limitColumns+' FROM plugin_archive_limits'+(lock?' FOR SHARE':''));
  return limits!;
}
const appOrigin=()=>new URL(process.env.APP_ORIGIN??'http://localhost:5173');
function contentOrigin() {
  const app=appOrigin();
  const content=new URL(app);
  if (process.env.PLUGIN_ASSET_ORIGIN) {
    try {
      const url=new URL(process.env.PLUGIN_ASSET_ORIGIN);
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password ||
          url.hostname.replace(/\.$/,'')===app.hostname.replace(/\.$/,'') ||
          url.pathname!=='/' || url.search || url.hash || (app.protocol==='https:' && url.protocol!=='https:'))
        throw Error();
      return url;
    } catch { throw new ApiError(503,'PLUGIN_ASSET_CONFIG','Configure a separate plugin content hostname'); }
  }
  // Dev uses the same published port. Distinct hostnames keep host-only cookies off asset requests.
  if (app.hostname==='localhost') content.hostname='127.0.0.1';
  else if (isIPv4(app.hostname)) content.hostname='[::ffff:'+app.hostname+']';
  else if (app.hostname.startsWith('[')) throw new ApiError(503,'PLUGIN_ASSET_CONFIG','Set a plugin content hostname');
  else content.hostname='plugin-assets.'+app.hostname;
  return content;
}
export function pluginAssetBase(installationId:string) {
  return contentOrigin().origin+'/api/plugin-assets/'+parse(idSchema,installationId)+'/';
}

export async function validateArchive(client:PoolClient,id:string,actorId:string,manifest:PluginManifest,sha256?:string) {
  const {rows:[archive]}=await client.query<{bundled:boolean;matches:boolean;sha256:string|null}>(
    'SELECT manifest IS NOT NULL AS bundled, manifest=$3::jsonb AS matches, sha256 FROM plugin_archives WHERE id=$1 AND owner_id=$2 FOR UPDATE',
    [id,actorId,manifest]);
  if (!archive) throw notFound();
  if (archive.bundled && (!archive.matches || archive.sha256!==sha256) || sha256 && archive.sha256!==sha256)
    throw checksumMismatch();
  if (manifest.kind==='remote' && !archive.bundled) throw invalidManifest();
  const active=await client.query(`SELECT 1 FROM plugin_installations WHERE archive_id=$1 OR previous_archive_id=$1
    UNION ALL SELECT 1 FROM plugin_operations WHERE archive_id=$1 AND status='pending' LIMIT 1`,[id]);
  if (active.rowCount) throw new ApiError(409,'PLUGIN_ARCHIVE_USED','Upload an archive for this installation');
  if (manifest.kind==='remote') return;
  const {rows}=await client.query<{path:string;media_type:string}>('SELECT path,media_type FROM plugin_archive_assets WHERE archive_id=$1',[id]);
  validateAssets(manifest,new Map(rows.map(row=>['/'+row.path,row.media_type])));
  contentOrigin();
}

function validateAssets(manifest:PluginManifest,files:Map<string,string>) {
  if (manifest.modules.some(m=>m.url && files.get(m.url)!=='text/html') || (manifest.icon && !files.get(manifest.icon)?.startsWith('image/')))
    throw new ApiError(400,'PLUGIN_ARCHIVE_ASSET','A manifest page or icon is missing from the archive or has the wrong type');
}

export async function readArchive(bytes:Buffer,expected?:string) {
  const sha256=createHash('sha256').update(bytes).digest('hex');
  if (expected && expected!==sha256) throw checksumMismatch();
  const assets=await inspectArchive(bytes);
  const metadata=assets.find(asset=>asset.path==='manifest.json');
  let manifest:PluginManifest|undefined;
  if (metadata) {
    if (metadata.bytes.length>65536) throw invalidManifest();
    try {
      manifest=parse(pluginManifestSchema,JSON.parse(metadata.bytes.toString('utf8')) as unknown);
    } catch {
      throw invalidManifest();
    }
    if (manifest.kind==='static') validateAssets(manifest,new Map(assets.map(asset=>['/'+asset.path,asset.type])));
  } else if (expected) throw invalidManifest();
  return {sha256,manifest,archiveBytes:bytes.length,assets:assets.filter(asset=>asset!==metadata)};
}

export async function persistArchive(db:Database,actorId:string,archive:Awaited<ReturnType<typeof readArchive>>,actor?:Actor) {
  const {sha256,manifest,assets}=archive;
  const archiveId=await db.transaction(async ({client})=>{
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,4124))',[actorId]);
    if (actor) await requireLiveMutationToken(client,actor);
    const limits=await archiveLimits(client,true);
    if (archive.archiveBytes>limits.archiveBytes) throw tooLarge();
    const {rows:[usage]}=await client.query<{count:number}>(`
      SELECT count(*)::int AS count FROM plugin_archives a WHERE a.owner_id=$1
      AND NOT EXISTS (SELECT FROM plugin_installations p WHERE p.archive_id=a.id OR p.previous_archive_id=a.id)
      AND NOT EXISTS (SELECT FROM plugin_operations o WHERE o.archive_id=a.id AND o.status='pending')`,[actorId]);
    if (usage!.count>=limits.stagedPerOwner)
      throw new ApiError(409,'PLUGIN_ARCHIVE_QUOTA','You have reached the limit for staged plugin archives');
    const {rows:[staged]}=await client.query<{id:string}>(
      'INSERT INTO plugin_archives(owner_id,manifest,sha256) VALUES($1,$2,$3) RETURNING id',[actorId,manifest??null,sha256]);
    for (const asset of assets) await client.query(
      'INSERT INTO plugin_archive_assets(archive_id,path,media_type,content) VALUES($1,$2,$3,$4)',
      [staged!.id,asset.path,asset.type,asset.bytes]);
    return staged!.id;
  });
  return {archiveId,sha256,manifest};
}

export async function stageArchive(db:Database,actor:Actor,bytes:Buffer,expected?:string) {
  if (bytes.length>(await archiveLimits(db.pool)).archiveBytes) throw tooLarge();
  return persistArchive(db,actor.id,await readArchive(bytes,expected),actor);
}

export async function downloadArchive(db:Database,url:string,signal?:AbortSignal) {
  const limit=(await archiveLimits(db.pool)).archiveBytes;
  const res=await siteOutbound(db.pool).request(url,{signal,maxRedirects:0,maxResponseBytes:limit}).catch((error:unknown)=>{
    if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code === 'OUTBOUND_SIZE')
      throw tooLarge();
    throw error;
  });
  if (res.status!==200) throw new ApiError(400,'PLUGIN_ARCHIVE_URL','Could not download the plugin archive');
  if (res.body.length>limit) throw tooLarge();
  return res;
}

@Injectable()
export class PluginArchiveRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }
  async purge() {
    const {rowCount}=await this.db.pool.query(`
      WITH expired AS (
        SELECT a.id FROM plugin_archives a WHERE a.created_at<now()-interval '1 day'
        AND NOT EXISTS (SELECT FROM plugin_installations i WHERE i.archive_id=a.id OR i.previous_archive_id=a.id)
        AND NOT EXISTS (SELECT FROM plugin_operations o WHERE o.archive_id=a.id AND o.status='pending')
        ORDER BY a.created_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM plugin_archives a USING expired e WHERE a.id=e.id`);
    return rowCount;
  }
}

@Controller('admin/plugins/archives')
@Require('plugins.configure')
export class PluginArchiveUpload {
  constructor(@Inject(Database) private readonly db:Database) {}
  @ApiResponse(pluginArchiveUploadSchema)
  @Post() @ApiUpload('file')
  @UseInterceptors(FileInterceptor('file',{limits:{fileSize:pluginArchiveHardLimit+1,files:1,fields:0,parts:2}}))
  async upload(@Req() req:ActorRequest,@UploadedFile() file?:{buffer:Buffer}) {
    if (!file?.buffer) throw new ApiError(400,'PLUGIN_ARCHIVE_INVALID','Provide one ZIP file');
    return stageArchive(this.db,req.actor,file.buffer);
  }

  @ApiResponse(pluginArchiveUploadSchema)
  @Post('url')
  async download(@Req() req:ActorRequest,@ApiBody(pluginArchiveUrlSchema) body:unknown) {
    const {url,sha256}=parse(pluginArchiveUrlSchema,body);
    const archive=await downloadArchive(this.db,url).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()>=500)
        throw new ApiError(400,'PLUGIN_ARCHIVE_URL','Could not download the plugin archive');
      throw error;
    });
    return stageArchive(this.db,req.actor,archive.body,sha256);
  }

  @Get('limits') @Require('plugins.manage') @ApiResponse(pluginArchiveLimitsSchema)
  limits() {return archiveLimits(this.db.pool);}

  @Patch('limits') @Require('plugins.manage') @ApiResponse(pluginArchiveLimitsSchema)
  async updateLimits(@ApiBody(pluginArchiveLimitsSchema) body:unknown) {
    const {revision,archiveBytes,stagedPerOwner}=parse(pluginArchiveLimitsSchema,body);
    const {rows:[row]}=await this.db.pool.query<PluginArchiveLimits>(`
      UPDATE plugin_archive_limits SET revision=revision+1,archive_bytes=$2,staged_per_owner=$3
      WHERE revision=$1 RETURNING ${limitColumns}`,[revision,archiveBytes,stagedPerOwner]);
    if (!row) throw new ApiError(409,'PLUGIN_ARCHIVE_LIMITS_CHANGED','Archive limits changed. Reload and try again.');
    return row;
  }
}

@Controller('plugin-assets')
export class PluginAssets {
  constructor(@Inject(Database) private readonly db:Database) {}
  @ApiMediaType('application/octet-stream')
  @Get(':pluginAssetId/*assetPath') @UnscopedParams('pluginAssetId','assetPath') @Public()
  async file(@Req() req:Request,@Param('pluginAssetId') id:string,@Param('assetPath') segments:string[]|string,@Res() res:Response) {
    const content=contentOrigin();
    if (req.headers.host?.toLowerCase()!==content.host || req.headers.cookie || req.headers.authorization) throw notFound();
    const path=Array.isArray(segments)?segments.join('/'):segments;
    if (!idSchema.safeParse(id).success || !path || path==='manifest.json' || path.length>511 || !assetPathPattern.test(path)) throw notFound();
    const {rows:[asset]}=await this.db.pool.query<{media_type:string;content:Buffer}>(`
      SELECT a.media_type,a.content FROM plugin_installations i JOIN users u ON u.id=i.account_id AND u.active
      JOIN plugin_archive_assets a ON a.archive_id=i.archive_id AND a.path=$2
      WHERE i.id=$1 AND i.enabled AND i.manifest->>'kind'='static'`,[id,path]);
    if (!asset) throw notFound();
    const base=pluginAssetBase(id);
    // This isolated content origin is embedded by Taskcup's sandboxed relay.
    res.removeHeader('X-Frame-Options');
    res.set({
      'Content-Type':asset.media_type,
      'Content-Security-Policy':[
        'sandbox allow-scripts allow-forms allow-popups',"default-src 'none'","base-uri 'none'","form-action 'none'",
        'frame-ancestors '+appOrigin().origin, 'script-src '+base,'style-src '+base,'img-src '+base,
      ].join('; '),
      'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-store',
      // Module scripts from the sandbox have an opaque origin and carry no credentials.
      'Access-Control-Allow-Origin':'*',
    });
    res.send(asset.content);
  }
}
