import {Inject, Injectable, StreamableFile} from '@nestjs/common';
import {onboardingAssetLimit, type OnboardingMedia} from '@taskcup/shared';
import type {Response} from 'express';
import {ApiError, Database} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {detectVideoType, videoHeaderBytes} from '../../core/video-container';
import {activeOnboarding, lockOnboarding, missingOnboarding, unfinishedOnboarding} from './onboarding';
import {validRaster} from './raster';

export type OnboardingUpload = {buffer:Buffer;originalname:string;mimetype:string};
const columns = `id,name,content_type AS "contentType",size`;
const memberCheck = ` AND EXISTS (
  SELECT ${activeOnboarding} ${unfinishedOnboarding}
  AND p.campaign_id=a.campaign_id AND EXISTS (
    SELECT FROM jsonb_array_elements(r.content->'steps') step
    WHERE a.id::text IN (step->>'imageId',step->>'videoId')
  )
)`;

function verifiedType({buffer,mimetype}: OnboardingUpload): OnboardingMedia['contentType'] {
  if (mimetype === 'image/png' || mimetype === 'image/jpeg' || mimetype === 'image/webp') {
    if (validRaster('data:'+mimetype+';base64,'+buffer.toString('base64'))) return mimetype;
  }
  if (mimetype === 'video/mp4' || mimetype === 'video/webm') {
    const header = buffer.subarray(0,videoHeaderBytes);
    if (detectVideoType(header,buffer.length,{checkCompatibleBrands:true}) === mimetype) return mimetype;
  }
  throw new ApiError(400,'INVALID_INPUT','Choose a supported raster image or MP4/WebM video');
}

function selection(range: string | undefined, size: number, res: Response) {
  if (range === undefined) return {start:0,end:size-1};
  const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(range);
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
    if (start <= end) {
      res.status(206).set('Content-Range',`bytes ${start}-${end}/${size}`);
      return {start,end};
    }
  }
  res.set('Content-Range','bytes */'+size);
  throw new ApiError(416,'INVALID_RANGE','Requested byte range is outside this asset');
}

@Injectable()
export class OnboardingAssets {
  constructor(@Inject(Database) private readonly db: Database) {}

  async list(campaign: string, page: {limit:number;cursor?:string}) {
    if (!(await this.db.pool.query('SELECT FROM admin_onboarding_campaigns WHERE id=$1',[campaign])).rowCount)
      throw missingOnboarding();
    return queryPage<OnboardingMedia>(this.db,{
      sql:`SELECT ${columns} FROM admin_onboarding_assets WHERE campaign_id=$1`,values:[campaign],
    },page,byName);
  }

  upload(campaign: string, file: OnboardingUpload | undefined) {
    if (!file?.buffer.length) throw new ApiError(400,'INVALID_INPUT','Attach one file using the file field');
    if (file.buffer.length > onboardingAssetLimit) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Onboarding asset exceeds the upload limit');
    const type = verifiedType(file);
    const decodedName = Buffer.from(file.originalname,'latin1').toString('utf8');
    const name = (decodedName.includes('\uFFFD') ? file.originalname : decodedName)
      .replace(/[\x00-\x1f\x7f\p{Cs}]/gu,'').trim().slice(0,180) || 'media';
    return this.db.transaction(async ({client}) => {
      await lockOnboarding(client,campaign);
      const {rows:[usage]} = await client.query<{full:boolean}>(
        'SELECT count(*)>=30 OR coalesce(sum(size),0)+$2>67108864 AS full FROM admin_onboarding_assets WHERE campaign_id=$1',
        [campaign,file.buffer.length]);
      if (usage?.full) throw new ApiError(409,'ONBOARDING_ASSET_LIMIT','This experience has reached its asset storage limit');
      const {rows:[asset]} = await client.query<OnboardingMedia>(`
        INSERT INTO admin_onboarding_assets(campaign_id,name,content_type,bytes) VALUES($1,$2,$3,$4)
        RETURNING ${columns}`,[campaign,name,type,file.buffer]);
      return asset!;
    });
  }

  remove(campaign: string, input: string) {
    const asset = input.toLowerCase();
    return this.db.transaction(async ({client}) => {
      const current = await lockOnboarding(client,campaign);
      if (!(await client.query('SELECT FROM admin_onboarding_assets WHERE campaign_id=$1 AND id=$2',[campaign,asset])).rowCount)
        throw missingOnboarding();
      const draftUses = current.draft.steps.some(step => step.imageId === asset || step.videoId === asset);
      const protectedAsset = draftUses || (await client.query(`
        SELECT FROM admin_onboarding_revisions r CROSS JOIN LATERAL jsonb_array_elements(r.content->'steps') step
        WHERE r.campaign_id=$1 AND $2::text IN (step->>'imageId',step->>'videoId')
          AND (r.revision=$3 OR EXISTS (SELECT FROM admin_onboarding_progress p WHERE p.campaign_id=r.campaign_id
            AND p.revision=r.revision AND p.completed_at IS NULL AND p.skipped_at IS NULL)) LIMIT 1`,
      [campaign,asset,current.publishedRevision])).rowCount;
      if (protectedAsset) throw new ApiError(409,'ONBOARDING_ASSET_IN_USE','An onboarding step still uses this asset');
      await client.query('DELETE FROM admin_onboarding_assets WHERE campaign_id=$1 AND id=$2',[campaign,asset]);
    });
  }

  read(user: string|null, campaign: string, id: string, range: string|undefined, res: Response) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[asset]} = await client.query<OnboardingMedia>(`
        SELECT ${columns} FROM admin_onboarding_assets a WHERE ${user
          ? 'campaign_id=$2 AND id=$3' + memberCheck : 'campaign_id=$1 AND id=$2'}
      `,user ? [user,campaign,id] : [campaign,id]);
      if (!asset) throw missingOnboarding();
      res.set('Accept-Ranges','bytes');
      const {start,end} = selection(range,asset.size,res);
      const length = end-start+1;
      const {rows:[content]} = await client.query<{bytes:Buffer}>(
        'SELECT substring(bytes FROM $2 FOR $3) AS bytes FROM admin_onboarding_assets WHERE id=$1',
        [id,start+1,length]);
      return new StreamableFile(content!.bytes,{type:asset.contentType,length,disposition:'inline'});
    });
  }
}
