import {Controller, Get, Inject, Injectable, Put, Req} from '@nestjs/common';
import {goalScheduleSchema, type GoalScheduleSettings} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, wakeWorkOnCommit, type ActorRequest} from '../../core';
import {ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {readSiteSetting} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {TransferWorker} from '../../core/transfer-worker';
import type {IssueConnection} from '../issues';
import {enqueueMailNotice} from '../mail';

export const scheduleKinds = ['project-reminder','project-digest','goal-reminder','goal-digest'] as const;
export type ScheduleKind = typeof scheduleKinds[number];
export type ScheduleSource = 'taskcup' | 'home';
type ScheduleWindow = {kind: ScheduleKind; period: string; startsAt: string; endsAt: string; timeZone: string};
type Move = Omit<ScheduleWindow,'timeZone'> & {projectId: string; source: ScheduleSource; timeZone?: string; siteZone?: string};

const columns = `enabled,version,hour,project_reminder_day AS "projectReminderDay",project_digest_day AS "projectDigestDay",
 goal_reminder_day AS "goalReminderDay",goal_digest_day AS "goalDigestDay",score_mode AS "scoreMode"`;
const empty = z.object({}).strict();

function audience(source: ScheduleSource, kind: ScheduleKind, project: string) {
  const digest = kind.endsWith('digest');
  if (source === 'home') return digest
    ? `SELECT user_id FROM goal_home_project_followers WHERE home_project_id=${project} AND following`
    : `SELECT owner_id AS user_id FROM goal_home_projects WHERE id=${project} AND archived_at IS NULL`;
  if (kind.startsWith('goal-')) return digest
    ? `SELECT f.user_id FROM goal_followers f JOIN project_goals g ON g.id=f.goal_id
      WHERE g.project_id=${project} AND g.archived_at IS NULL AND f.following`
    : `SELECT owner_id AS user_id FROM project_goals WHERE project_id=${project}
      AND archived_at IS NULL AND status NOT IN ('achieved','dropped','paused')`;
  return digest
    ? `SELECT user_id FROM goal_project_followers WHERE project_id=${project} AND following`
    : `SELECT lead_id AS user_id FROM projects WHERE id=${project} AND NOT archived`;
}

@Injectable()
export class GoalSchedule extends TransferWorker {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {
    super({busyMs: 60_000, idleMs: 60_000, retryMs: 60_000});
  }

  async read(client: IssueConnection = this.db.pool) {
    const {rows:[row]} = await client.query<GoalScheduleSettings>('SELECT ' + columns + ' FROM goal_schedule_settings WHERE singleton');
    return row!;
  }

  change(actor: ActorRequest['actor'], input: GoalScheduleSettings) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'goals.schedule.manage',{},client,'write'))
        throw new ApiError(403,'FORBIDDEN','Status update scheduling is restricted to administrators');
      await requireLiveMutationToken(client,actor);
      const {rows:[updated]} = await client.query<GoalScheduleSettings>(`
        UPDATE goal_schedule_settings SET enabled=$1,hour=$2,project_reminder_day=$3,project_digest_day=$4,
          goal_reminder_day=$5,goal_digest_day=$6,score_mode=$7,version=version+1 WHERE singleton AND version=$8 RETURNING ${columns}`,
      [input.enabled,input.hour,input.projectReminderDay,input.projectDigestDay,input.goalReminderDay,input.goalDigestDay,input.scoreMode,input.version]);
      if (!updated) throw new ApiError(409,'GOAL_SCHEDULE_STALE','The status update schedule changed while you were editing it');
      return updated;
    });
  }

  protected async transferBatch() {
    await this.enqueueDue();
    return false;
  }

  async enqueueDue(now = new Date()) {
    return this.db.transaction(async ({client}) => {
      const {rows:[claim]} = await client.query<{locked: boolean}>(
        "SELECT pg_try_advisory_xact_lock(hashtext('goals.schedule.dispatch')) AS locked",
      );
      if (!claim?.locked) return;
      const settings = await this.read(client);
      if (!settings.enabled) return;
      const siteZone = await readSiteSetting(client,'timeZone');
      const {rows} = await client.query<ScheduleWindow>(`
        WITH configured AS (
          SELECT DISTINCT time_zone FROM users WHERE time_zone IS NOT NULL
          UNION SELECT $2::text
        ), clock AS (
          SELECT c.time_zone,$1::timestamptz AT TIME ZONE zone.name AS local
          FROM configured c JOIN pg_timezone_names zone ON lower(zone.name)=lower(c.time_zone)
        ), periods AS (SELECT *,date_trunc('week',local) AS week,date_trunc('month',local) AS month FROM clock),
        windows AS (
          SELECT time_zone,local,kind,period,period+make_interval(days=>target_day-1,hours=>$7) AS due,starts_at,ends_at
          FROM periods CROSS JOIN LATERAL (VALUES
            ('project-reminder',week,$3::int,week,week+interval '7 days'),
            ('project-digest',week,$4::int,week-interval '7 days',week),
            ('goal-reminder',month,least($5::int,extract(day FROM month+interval '1 month - 1 day')::int),
              month,month+interval '1 month'),
            ('goal-digest',month,least($6::int,extract(day FROM month+interval '1 month - 1 day')::int),
              month-interval '1 month'+make_interval(days=>least($6::int,extract(day FROM month-interval '1 day')::int)-1,hours=>$7),
              month+make_interval(days=>least($6::int,extract(day FROM month+interval '1 month - 1 day')::int)-1,hours=>$7))
          ) schedule(kind,period,target_day,starts_at,ends_at)
        ), claimed AS (
          INSERT INTO goal_schedule_windows(kind,period,time_zone,cutoff_at)
          SELECT kind,period::date,time_zone,ends_at AT TIME ZONE time_zone FROM windows WHERE local>=due
          ON CONFLICT DO NOTHING RETURNING kind,period,time_zone
        )
        SELECT w.kind,c.period::text,w.time_zone AS "timeZone",
          coalesce((SELECT prior.cutoff_at FROM goal_schedule_windows prior
            WHERE w.kind='goal-digest' AND prior.kind=w.kind AND prior.time_zone=w.time_zone AND prior.period<c.period
            ORDER BY prior.period DESC LIMIT 1),w.starts_at AT TIME ZONE w.time_zone)::text AS "startsAt",
          (w.ends_at AT TIME ZONE w.time_zone)::text AS "endsAt"
        FROM windows w JOIN claimed c ON c.kind=w.kind AND c.period=w.period::date AND c.time_zone=w.time_zone ORDER BY w.kind,w.time_zone`,
      [now,siteZone,settings.projectReminderDay,settings.projectDigestDay,settings.goalReminderDay,settings.goalDigestDay,settings.hour]);
      for (const window of rows) {
        const matchingZone = (source: ScheduleSource) => `EXISTS (SELECT FROM (${audience(source,window.kind,'p.id')}) a
          JOIN users u ON u.id=a.user_id WHERE coalesce(u.time_zone,$2)=$3)`;
        const home = window.kind.startsWith('project-') ? `
          UNION ALL SELECT 'home',p.id,p.owner_id FROM goal_home_projects p WHERE p.archived_at IS NULL AND ${matchingZone('home')}` : '';
        const {rowCount} = await client.query(`WITH scope AS (
          SELECT 'taskcup'::text AS source,p.id,p.lead_id AS owner_id FROM projects p WHERE NOT p.archived AND ${matchingZone('taskcup')}${home}
        )
        INSERT INTO goal_schedule_jobs(source,project_id,actor_id,moves)
        SELECT source,id,owner_id,jsonb_build_array($1::jsonb || jsonb_build_object('projectId',id,'source',source)) FROM scope
        ORDER BY source,id ON CONFLICT (source,project_id) WHERE state IN ('queued','running')
        DO UPDATE SET moves=goal_schedule_jobs.moves || excluded.moves`, [JSON.stringify({...window,siteZone}),siteZone,window.timeZone]);
        if (rowCount) wakeWorkOnCommit(client, 'goal_schedule_jobs');
      }
    });
  }
}

@Injectable()
export class GoalScheduleWorker extends IssueTransferWorker<Move> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      touches: ['goal_schedule_notices','mail_delivery'],
      table: 'goal_schedule_jobs', lock: 'goals.schedule.work', errorCode: 'GOAL_SCHEDULE_JOB_FAILED',
      publishOnCompletion: false, batchSize: 100,
      fairness: {owners: 'goal_schedule_owners', dispatchSequence: 'goal_schedule_dispatch', ownerColumn: 'project_id'},
      moveBatch: async ({client}, job, move, size) => {
        const {kind,source,projectId,period,startsAt,endsAt,siteZone,timeZone} = move;
        const {rows} = await client.query<{id: string; user_id: string}>(`
          WITH recipients AS (
            SELECT DISTINCT a.user_id FROM (${audience(source,kind,'$1')}) a JOIN users u ON u.id=a.user_id
            WHERE ($2::uuid IS NULL OR a.user_id>$2) AND ($9::text IS NULL OR coalesce(u.time_zone,$10)=$9)
            ORDER BY user_id LIMIT $3
          ), inserted AS (
            INSERT INTO goal_schedule_notices(source,project_id,user_id,kind,period,starts_at,ends_at)
            SELECT $4,$1,user_id,$5,$6,$7,$8 FROM recipients
            ON CONFLICT DO NOTHING RETURNING id,user_id
          )
          SELECT r.user_id,i.id FROM recipients r LEFT JOIN inserted i USING(user_id) ORDER BY r.user_id`,
        [projectId,job.cursor,size,source,kind,period,startsAt,endsAt,timeZone ?? null,siteZone ?? null]);
        for (const row of rows) if (row.id) await enqueueMailNotice(client,'goals.schedule.' + kind,row.id,row.user_id);
        return rows.map(row => row.user_id);
      },
    });
  }
}

@Controller('admin/goals/schedule')
@Require('goals.schedule.manage')
export class GoalScheduleController {
  constructor(@Inject(GoalSchedule) private readonly schedule: GoalSchedule) {}

  @Get()
  @ApiResponse(goalScheduleSchema)
  read(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.schedule.read();
  }

  @Put()
  @ApiResponse(goalScheduleSchema)
  update(@Req() req: ActorRequest,@ApiBody(goalScheduleSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.schedule.change(req.actor,parse(goalScheduleSchema,body));
  }
}
