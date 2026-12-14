import {Inject, Injectable} from '@nestjs/common';
import type {OnboardingAssignment, OnboardingCampaign, OnboardingRecord} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, Database, type Transaction} from '../../core';
import {validatePrincipals} from '../../core/permission-principals';
import {byName, queryPage} from '../../core/pagination';

type Connection = Pick<PoolClient, 'query'>;
type PageInput = {limit:number;cursor?:string};
type CampaignRow = {id:string;revision:number;publishedRevision:number|null;draft:OnboardingCampaign};
type RecordRow = CampaignRow & Pick<OnboardingRecord,'metrics'|'name'>;
export const missingOnboarding = () => new ApiError(404,'NOT_FOUND','Onboarding experience or asset not found');
const stale = () => new ApiError(409,'CONFLICT','The onboarding draft has changed');

const recordFields = `c.id,c.revision,c.published_revision AS "publishedRevision",c.draft,c.draft->>'name' AS name`;
const metricFields = `(SELECT jsonb_build_object('started',count(started_at),'completed',count(completed_at),'skipped',count(skipped_at))
  FROM admin_onboarding_progress p WHERE p.campaign_id=c.id) AS metrics`;

function asRecord({draft,name: _name,...record}: RecordRow): OnboardingRecord {
  return {...record,...draft};
}

export async function lockOnboarding(connection: Connection, id: string) {
  const {rows:[row]} = await connection.query<CampaignRow>(
    `SELECT ${recordFields} FROM admin_onboarding_campaigns c WHERE c.id=$1 FOR UPDATE`,[id]);
  if (!row) throw missingOnboarding();
  return row;
}

async function validateAudience(connection: Connection, {audience}: OnboardingCampaign) {
  if (audience.kind !== 'everyone')
    await validatePrincipals(connection,audience.ids.map(id => audience.kind+':'+id),true);
}

async function validateMedia(connection: Connection, id: string, steps: OnboardingCampaign['steps']) {
  const media = steps.flatMap(({imageId,videoId}) => [
    ...(imageId ? [{id:imageId,type:'image'}] : []),
    ...(videoId ? [{id:videoId,type:'video'}] : []),
  ]);
  if (media.length && (await connection.query(`
    SELECT FROM jsonb_to_recordset($2) AS m(id uuid,type text)
    JOIN admin_onboarding_assets a ON a.id=m.id AND a.campaign_id=$1 AND split_part(a.content_type,'/',1)=m.type
  `,[id,JSON.stringify(media)])).rowCount !== media.length) throw missingOnboarding();
}

async function publishSiteChange({client,publish}: Transaction) {
  const {rows:[row]} = await client.query<{version:number}>(
    'UPDATE admin_site_settings SET version=version+1 WHERE singleton RETURNING version');
  publish({type:'admin-settings.changed',payload:{version:row!.version}});
}

// A user's pinned revision survives edits. Disabling a campaign or removing
// eligibility prevents further display and delivery, including direct media URLs.
export const activeOnboarding = `
  FROM admin_onboarding_progress p JOIN admin_onboarding_campaigns c ON c.id=p.campaign_id
  JOIN admin_onboarding_revisions r ON r.campaign_id=p.campaign_id AND r.revision=p.revision
  JOIN users u ON u.id=p.user_id
  WHERE p.user_id=$1 AND u.active AND NOT u.service_account AND NOT u.anonymous_author
    AND c.published_revision IS NOT NULL AND admin_onboarding_matches(u.id,r.content->'audience')`;
export const unfinishedOnboarding = ' AND p.completed_at IS NULL AND p.skipped_at IS NULL';

@Injectable()
export class AdminOnboarding {
  constructor(@Inject(Database) private readonly db: Database) {}

  async list(page: PageInput) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await queryPage<CampaignRow & {name:string}>(this.db, {
        sql:`SELECT ${recordFields} FROM admin_onboarding_campaigns c`,
      },page,byName,client);
      if (!result.items.length) return {...result,items:[]};
      const {rows} = await client.query<{id:string;metrics:OnboardingRecord['metrics']}>(`
        SELECT c.id,${metricFields} FROM admin_onboarding_campaigns c WHERE c.id=ANY($1::uuid[])`,
      [result.items.map(({id}) => id)]);
      const metrics = new Map(rows.map(row => [row.id,row.metrics]));
      return {...result,items:result.items.map(row => asRecord({...row,metrics:metrics.get(row.id)!}))};
    });
  }

  async read(id: string, connection: Connection = this.db.pool) {
    const {rows:[row]} = await connection.query<RecordRow>(`
      SELECT ${recordFields},${metricFields} FROM admin_onboarding_campaigns c WHERE c.id=$1`,[id]);
    if (!row) throw missingOnboarding();
    return asRecord(row);
  }

  create(input: OnboardingCampaign) {
    return this.db.transaction(async ({client}) => {
      await validateAudience(client,input);
      const {rows:[created]} = await client.query<{id:string}>(
        'INSERT INTO admin_onboarding_campaigns(draft) VALUES($1) RETURNING id',[JSON.stringify(input)]);
      await validateMedia(client,created!.id,input.steps);
      return this.read(created!.id,client);
    });
  }

  edit(id: string, {revision,...input}: OnboardingCampaign & {revision:number}) {
    return this.db.transaction(async ({client}) => {
      const current = await lockOnboarding(client,id);
      if (current.revision !== revision) throw stale();
      await validateAudience(client,input);
      await validateMedia(client,id,input.steps);
      await client.query('UPDATE admin_onboarding_campaigns SET draft=$2,revision=revision+1 WHERE id=$1',[id,JSON.stringify(input)]);
      return this.read(id,client);
    });
  }

  publication(id: string, revision: number, published: boolean) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      // Different records can otherwise publish the same audience concurrently.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('admin-onboarding-publication',0))");
      const current = await lockOnboarding(client,id);
      if (current.revision !== revision) throw stale();
      const next = published ? revision : null;
      if (current.publishedRevision === next) return this.read(id,client);
      if (published) {
        await validateAudience(client,current.draft);
        const {audience} = current.draft;
        const {rowCount} = await client.query(`
          SELECT FROM admin_onboarding_campaigns c
          JOIN admin_onboarding_revisions r ON r.campaign_id=c.id AND r.revision=c.published_revision
          WHERE c.id<>$1 AND r.content->'audience'->>'kind'=$2
            AND ($2='everyone' OR (r.content->'audience'->'ids') ?| $3::text[]) LIMIT 1`,
        [id,audience.kind,audience.kind === 'everyone' ? [] : audience.ids]);
        if (rowCount) throw new ApiError(409,'ONBOARDING_AUDIENCE_CONFLICT','Another published experience uses this audience');
        await client.query(`INSERT INTO admin_onboarding_revisions(campaign_id,revision,content) VALUES($1,$2,$3)
          ON CONFLICT DO NOTHING`,[id,revision,JSON.stringify(current.draft)]);
      }
      await client.query('UPDATE admin_onboarding_campaigns SET published_revision=$2 WHERE id=$1',[id,next]);
      await publishSiteChange(tx);
      return this.read(id,client);
    });
  }

  remove(id: string, revision: number) {
    return this.db.transaction(async tx => {
      const current = await lockOnboarding(tx.client,id);
      if (current.revision !== revision) throw stale();
      await tx.client.query('DELETE FROM admin_onboarding_campaigns WHERE id=$1',[id]);
      if (current.publishedRevision !== null) await publishSiteChange(tx);
    });
  }

  async audienceOptions(page: PageInput) {
    const groups = await queryPage<{id:string;name:string}>(this.db,{sql:'SELECT id,name FROM permission_groups'},page,byName);
    const {rows:roles} = await this.db.pool.query<{id:string;name:string}>('SELECT id,name FROM permission_roles ORDER BY name,id');
    return {groups,roles};
  }

  async assignment(user: string): Promise<OnboardingAssignment> {
    const {rows:[row]} = await this.db.pool.query<NonNullable<OnboardingAssignment>>(`
      SELECT p.campaign_id AS id,p.revision,r.content->'steps' AS steps ${activeOnboarding} ${unfinishedOnboarding}`,[user]);
    return row ?? null;
  }

  progress(user: string, campaign: string, revision: number, status: 'started'|'completed'|'skipped') {
    return this.db.transaction(async ({client}) => {
      const {rows:[row]} = await client.query<{revision:number;finished:boolean}>(`
        SELECT p.revision,num_nonnulls(p.completed_at,p.skipped_at)>0 AS finished
        ${activeOnboarding} AND p.campaign_id=$2 FOR SHARE OF c FOR UPDATE OF p`,[user,campaign]);
      if (!row) throw missingOnboarding();
      if (row.revision !== revision) throw stale();
      if (row.finished) return;
      await client.query(`UPDATE admin_onboarding_progress SET started_at=coalesce(started_at,statement_timestamp()),
        completed_at=CASE WHEN $2='completed' THEN statement_timestamp() END,
        skipped_at=CASE WHEN $2='skipped' THEN statement_timestamp() END WHERE user_id=$1`,[user,status]);
    });
  }
}
