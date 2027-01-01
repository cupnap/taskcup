import {Controller, Get, HttpCode, Inject, Injectable, Put, Req} from '@nestjs/common';
import {
  idSchema, mentionRanges, myDayNextQuerySchema, myDayNextSchema, myDayPickSchema, myDaySchema, tokenAllows,
  type Actor, type MyDay, type MyDayIssue, type MyDayNext, type MyDayReply,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, visibleIssueSet, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {commentAudienceCte, commentAudienceSql, commentProjectKeys} from '../../core/comment-audience';
import {constantText, localeSql} from '../../core/issue-constant-text';
import {requireLiveMutationToken} from '../../core/token-admission';
import {projectZone} from './summary';

// A person's open work is read once and bounded: the rest stays one click away in the issue search.
const openIssues = 2000;
const ownActions = 300;
const startedIssues = 20;
const todayIssues = 20;
const nextIssues = 5;
const perProject = 2;
const waitingReplies = 10;
const discussedIssues = 100;
const recentNotifications = 1000;
const replyWindow = "interval '30 days'";
const idleAfter = "interval '7 days'";
const pickLimit = 50;

type Part = 'today' | 'started' | 'next';
type IssueRow = Omit<MyDayIssue, 'project'> & {part: Part; total: number; projectId: string; projectName: string};
type ReadRow = {capped: boolean; idle: number; items: IssueRow[] | null; projects: MyDay['projects'] | null};
type ReplyRow = Omit<MyDayReply, 'issue' | 'createdAt' | 'excerpt'> & {
  id: string; key: string; title: string; projectId: string; body: string | null; createdAt: Date;
};

const iso = (value: string) => new Date(value).toISOString();

function excerpt(body: string) {
  let text = body;
  for (const {start, end} of mentionRanges(body).reverse()) text = text.slice(0, start) + '@…' + text.slice(end);
  text = text.replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim();
  return text.length > 240 ? text.slice(0, 239).trimEnd() + '…' : text;
}

@Injectable()
export class MyDayReader {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async read(actor: Actor): Promise<MyDay> {
    const [issues, waiting] = await Promise.all([this.issues(actor, {today: todayIssues, started: startedIssues, next: nextIssues}), this.waiting(actor)]);
    return {...issues, waiting};
  }

  async next(actor: Actor, limit: number, projectId?: string): Promise<MyDayNext> {
    return (await this.issues(actor, {today: 0, started: 0, next: limit}, projectId)).next;
  }

  async pick(actor: Actor, issueId: string, picked: boolean) {
    await this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      if (!picked) {
        await client.query('DELETE FROM views_my_day_picks WHERE user_id=$1 AND issue_id=$2', [actor.id, issueId]);
        return;
      }
      const {values} = visibleIssueSet(this.access, actor, 'NULL::uuid[]');
      const {sql} = visibleIssueSet(this.access, actor, `ARRAY[$${values.length + 1}::uuid]`);
      const visible = await client.query(sql, [...values, issueId]);
      if (!visible.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Resource not found');
      await client.query(`INSERT INTO views_my_day_picks(user_id,issue_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [actor.id, issueId]);
      await client.query(`DELETE FROM views_my_day_picks WHERE user_id=$1 AND issue_id IN (
        SELECT issue_id FROM views_my_day_picks WHERE user_id=$1 ORDER BY picked_at DESC,issue_id OFFSET ${pickLimit})`, [actor.id]);
    });
  }

  private requireIssueRead(actor: Actor) {
    if (!tokenAllows(actor, 'issue.view')) throw new ApiError(403, 'FORBIDDEN', 'Issue read permission required');
  }

  private async issues(actor: Actor, limits: Record<Part, number>, projectId?: string): Promise<Omit<MyDay, 'waiting'>> {
    this.requireIssueRead(actor);
    const visible = visibleIssueSet(this.access, actor, 'ARRAY(SELECT id FROM assigned)');
    const values: unknown[] = [...visible.values];
    const bind = (value: unknown) => '$' + values.push(value);
    const me = bind(actor.id) + '::uuid';
    const only = projectId && bind(projectId) + '::uuid';
    const {rows: [result]} = await this.db.pool.query<ReadRow>(`WITH clock AS MATERIALIZED (
        SELECT (statement_timestamp() AT TIME ZONE ${projectZone(me)})::date AS today
      ), assigned AS MATERIALIZED (
        SELECT i.id FROM issues i JOIN issue_statuses s ON s.id=i.status_id AND s.category<>'done'
        WHERE i.assignee_id=${me} AND i.deleted_at IS NULL AND i.archived_at IS NULL ${only ? `AND i.project_id=${only}` : ''}
        ORDER BY (i.due_date<=current_date+14 OR i.id IN (SELECT issue_id FROM views_my_day_picks WHERE user_id=${me})) DESC NULLS LAST,
          i.updated_at DESC,i.id LIMIT ${openIssues}
      ), own AS MATERIALIZED (
        SELECT issue_id,max(at) AS at FROM (
          (SELECT c.issue_id,c.created_at AS at FROM issue_comments c WHERE c.author_id=${me} AND c.external_author IS NULL
            ORDER BY c.created_at DESC,c.id DESC LIMIT ${ownActions})
          UNION ALL
          (SELECT h.issue_id,h.created_at FROM issue_history h WHERE h.actor_id=${me} AND h.external_author IS NULL ORDER BY h.created_at DESC LIMIT ${ownActions})
        ) actions GROUP BY issue_id
      ), open AS MATERIALIZED (
        SELECT i.id,i.project_id,i.number,i.title,i.due_date,i.updated_at,greatest(i.updated_at,own.at) AS active_at,s.category,pick.issue_id IS NOT NULL AS picked,
          r.position,d.position AS usual,${constantText('p', localeSql(actor.language))} AS priority,p.color
        FROM (${visible.sql}) i JOIN issue_statuses s ON s.id=i.status_id
        LEFT JOIN views_my_day_picks pick ON pick.user_id=${me} AND pick.issue_id=i.id
        LEFT JOIN own ON own.issue_id=i.id
        LEFT JOIN issue_priorities p ON p.id=i.priority_id
        LEFT JOIN project_issue_priorities r ON r.project_id=i.project_id AND r.id=i.priority_id
        LEFT JOIN project_issue_priorities d ON d.project_id=i.project_id AND d.is_default
      ), parts AS (
        SELECT o.*,CASE WHEN picked OR due_date<=today THEN 'today' WHEN category='in_progress' THEN 'started' ELSE 'next' END AS part,
          due_date<today AS overdue,active_at<statement_timestamp()-${idleAfter} AS idle,
          CASE WHEN due_date<=today+14 THEN due_date END AS soon,
          CASE WHEN position<usual THEN position END AS raised
        FROM open o CROSS JOIN clock
      ), ranked AS (
        SELECT p.*,row_number() OVER (PARTITION BY part,project_id ORDER BY soon NULLS LAST,raised NULLS LAST,updated_at DESC,id) AS in_project
        FROM parts p
      ), numbered AS (
        SELECT r.*,count(*) OVER (PARTITION BY part)::int AS total,row_number() OVER (PARTITION BY part ORDER BY
          CASE WHEN part='next' AND in_project>${only ? openIssues : perProject} THEN 1 ELSE 0 END,
          CASE WHEN part<>'started' THEN soon END NULLS LAST,CASE WHEN part<>'started' THEN raised END NULLS LAST,
          CASE WHEN part='started' THEN active_at ELSE updated_at END DESC,id) AS place
        FROM ranked r
      ), shown AS (
        SELECT n.*,action.kind AS action_kind,action.at AS action_at FROM numbered n LEFT JOIN LATERAL (
          SELECT * FROM (
            (SELECT 'comment' AS kind,c.created_at AS at FROM issue_comments c
              WHERE c.issue_id=n.id AND c.author_id=${me} AND c.external_author IS NULL ORDER BY c.created_at DESC,c.id DESC LIMIT 1)
            UNION ALL
            (SELECT CASE WHEN h.field='statusId' THEN 'status' ELSE 'change' END,h.created_at FROM issue_history h
              WHERE h.issue_id=n.id AND h.actor_id=${me} AND h.external_author IS NULL ORDER BY h.created_at DESC,h.id DESC LIMIT 1)
          ) own ORDER BY at DESC LIMIT 1
        ) action ON n.part='started'
        WHERE n.part='today' AND n.picked AND ${limits.today}>0 OR n.place<=CASE n.part WHEN 'today' THEN ${limits.today} WHEN 'started' THEN ${limits.started} ELSE ${limits.next} END
      )
      SELECT (SELECT count(*)=${openIssues} FROM assigned) AS capped,
        (SELECT count(*)::int FROM parts WHERE part='started' AND idle) AS idle,
        (SELECT jsonb_agg(jsonb_build_object('part',n.part,'total',n.total,'id',n.id,'key',p.key||'-'||n.number,'title',n.title,
          'projectId',p.id,'projectName',p.name,'dueDate',n.due_date,'overdue',coalesce(n.overdue,false),'picked',n.picked,
          'priority',CASE WHEN n.raised IS NOT NULL THEN jsonb_build_object('name',n.priority,'color',n.color) END,'updatedAt',n.updated_at,
          'lastAction',CASE WHEN n.action_at IS NOT NULL THEN jsonb_build_object('kind',n.action_kind,'at',n.action_at) END,
          'idle',n.idle) ORDER BY n.place)
        FROM shown n JOIN projects p ON p.id=n.project_id) AS items,
      ${only ? 'NULL' : `(SELECT jsonb_agg(jsonb_build_object('id',p.id,'key',p.key,'name',p.name,'count',c.count) ORDER BY c.count DESC,p.name,p.id)
        FROM (SELECT project_id,count(*)::int AS count FROM parts WHERE part='next' GROUP BY project_id) c JOIN projects p ON p.id=c.project_id)`}::jsonb AS projects`,
    values);
    const list = (part: Part) => {
      const rows = (result?.items ?? []).filter(row => row.part === part);
      return {
        total: rows[0]?.total ?? 0,
        items: rows.map(({part: _part, total: _total, projectId: id, projectName: name, ...row}) => ({
          ...row, project: {id, name}, updatedAt: iso(row.updatedAt),
          lastAction: row.lastAction && {...row.lastAction, at: iso(row.lastAction.at)},
        })),
      };
    };
    return {today: list('today'), started: {...list('started'), idle: result?.idle ?? 0}, next: list('next'), capped: result?.capped ?? false, projects: result?.projects ?? []};
  }

  // A reply is awaited until the person comments on or changes the issue after the message.
  private async waiting(actor: Actor): Promise<MyDayReply[]> {
    this.requireIssueRead(actor);
    const visible = visibleIssueSet(this.access, actor, 'ARRAY(SELECT issue_id FROM mentioned UNION SELECT id FROM discussed)');
    const values: unknown[] = [...visible.values, actor.id];
    const me = '$' + values.length + '::uuid';
    const since = `statement_timestamp()-${replyWindow}`;
    const {rows} = await this.db.pool.query<ReplyRow>(`WITH mentioned AS MATERIALIZED (
        SELECT n.issue_id,n.actor_id,(item->>'commentId')::uuid AS comment_id,h.event_at FROM (
          SELECT id,issue_id,actor_id FROM notifications WHERE user_id=${me} AND issue_id IS NOT NULL AND last_event_at>${since}
          ORDER BY last_event_at DESC,id DESC LIMIT ${recentNotifications}
        ) n JOIN notification_changes h ON h.notification_id=n.id CROSS JOIN LATERAL jsonb_array_elements(h.changes) item
        WHERE item->>'kind'='mentioned' ORDER BY h.event_at DESC LIMIT ${discussedIssues}
      ), discussed AS MATERIALIZED (
        SELECT i.id FROM issues i JOIN issue_statuses s ON s.id=i.status_id AND s.category<>'done'
        CROSS JOIN LATERAL (SELECT c.created_at FROM issue_comments c WHERE c.issue_id=i.id ORDER BY c.created_at DESC,c.id DESC LIMIT 1) last
        WHERE i.assignee_id=${me} AND i.deleted_at IS NULL AND i.archived_at IS NULL AND last.created_at>${since}
        ORDER BY last.created_at DESC,i.id LIMIT ${discussedIssues}
      ), readable AS MATERIALIZED (
        SELECT i.id,i.project_id,i.number,i.title FROM (${visible.sql}) i
      ), ${commentAudienceCte(me, 'SELECT DISTINCT project_id FROM readable')}, messages AS (
        SELECT i.id AS issue_id,c.id AS comment_id,c.author_id,c.external_author,c.created_at AS at,c.body,false AS mentioned
        FROM discussed d JOIN readable i ON i.id=d.id CROSS JOIN LATERAL (
          SELECT c.* FROM issue_comments c WHERE c.issue_id=i.id AND ${commentAudienceSql('c', commentProjectKeys('i.project_id'))}
          ORDER BY c.created_at DESC,c.id DESC LIMIT 1
        ) c WHERE (c.author_id<>${me} OR c.external_author IS NOT NULL) AND c.created_at>${since}
        UNION ALL
        SELECT i.id,c.id,coalesce(c.author_id,m.actor_id),c.external_author,greatest(c.created_at,m.event_at),c.body,true
        FROM mentioned m JOIN readable i ON i.id=m.issue_id LEFT JOIN issue_comments c ON c.id=m.comment_id AND c.issue_id=i.id
          AND ${commentAudienceSql('c', commentProjectKeys('i.project_id'))}
        WHERE (m.comment_id IS NULL OR c.id IS NOT NULL) AND m.actor_id<>${me}
      ), latest AS (
        SELECT DISTINCT ON (issue_id) * FROM messages ORDER BY issue_id,at DESC,mentioned DESC
      )
      SELECT i.id,p.key||'-'||i.number AS key,i.title,i.project_id AS "projectId",l.comment_id AS "commentId",
        coalesce(l.external_author->>'name',u.name,'') AS author,l.mentioned,left(l.body,600) AS body,l.at AS "createdAt"
      FROM latest l JOIN readable i ON i.id=l.issue_id JOIN projects p ON p.id=i.project_id LEFT JOIN users u ON u.id=l.author_id
      WHERE NOT EXISTS (SELECT FROM issue_comments c WHERE c.issue_id=l.issue_id AND c.author_id=${me} AND c.external_author IS NULL AND c.created_at>l.at)
        AND NOT EXISTS (SELECT FROM issue_history h WHERE h.issue_id=l.issue_id AND h.actor_id=${me} AND h.external_author IS NULL AND h.created_at>l.at)
      ORDER BY l.at DESC,i.id LIMIT ${waitingReplies}`, values);
    return rows.map(({id, key, title, projectId, body, createdAt, ...row}) => ({
      ...row, issue: {id, key, title, projectId}, excerpt: body === null ? null : excerpt(body), createdAt: createdAt.toISOString(),
    }));
  }
}

const empty = z.object({}).strict();

@Controller('views/my-day')
@Require('views.personal.read')
export class MyDayController {
  constructor(@Inject(MyDayReader) private readonly day: MyDayReader) {}

  @Get() @ApiResponse(myDaySchema)
  read(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.day.read(req.actor);
  }

  @Get('next') @ApiResponse(myDayNextSchema)
  next(@Req() req: ActorRequest, @ApiQuery(myDayNextQuerySchema) query: unknown) {
    const {limit, projectId} = parse(myDayNextQuerySchema, query);
    return this.day.next(req.actor, limit, projectId);
  }

  @Put(':issueId') @Require('views.personal.write') @UnscopedParams('issueId')
  @HttpCode(204) @ApiAdditionalResponse(404)
  pick(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown, @ApiParam('issueId', idSchema) issueId: string,
    @ApiBody(myDayPickSchema) body: unknown) {
    parse(empty, query);
    return this.day.pick(req.actor, parse(idSchema, issueId), parse(myDayPickSchema, body).picked);
  }
}
