import {Controller, Get, Inject, Injectable, Req} from '@nestjs/common';
import {
  idSchema, pageResultSchema, tokenAllows, viewsActivityEntrySchema, viewsActivityQuerySchema,
  viewsSummaryQuerySchema, viewsSummarySchema, type Actor, type ViewsActivityEntry, type ViewsActivityQuery,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {commentAudienceCte, commentAudienceSql} from '../../core/comment-audience';
import {queryPage} from '../../core/pagination';
import {projectZone, summaryFilters, ViewsSummary} from './summary';

const pageResponse = pageResultSchema(viewsActivityEntrySchema);
const byRecency = {
  keys: [{column: 'createdAt', direction: 'desc', nulls: 'last'}, {column: 'eventId', direction: 'desc'}],
  id: {column: 'kind', direction: 'desc'},
} as const;

// Only changes to intrinsic issue fields have a cross-issue activity entry.
// Relationship, attachment, custom-field and restricted worklog history may
// depend on additional visibility checks in the issue history screen.
const sharedIssueFields = "'title','description','typeId','statusId','priorityId','assigneeId','dueDate','startDate','labels','resolution'";
const sharedIssueChange = `h.reference_project_id IS NULL AND h.field IN (${sharedIssueFields})`;

type ActivityRecord = Omit<ViewsActivityEntry, 'id' | 'createdAt'> & {eventId: string; createdAt: Date};

@Injectable()
export class ViewsActivity {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async page(actor: Actor, input: ViewsActivityQuery, projectId?: string) {
    if (!tokenAllows(actor, 'issue.view'))
      throw new ApiError(403, 'FORBIDDEN', 'Token scope does not permit this action');
    const personId = input.personId ?? (projectId ? undefined : actor.id);
    const values: unknown[] = [];
    const bind = (value: unknown) => '$' + values.push(value);
    const snapshot = personId || input.kind==='commented' ? this.access.issueSnapshotVisibility(actor, bind) : 'FALSE';
    const scope = snapshot === 'FALSE' ? this.access.visibleIssues(actor) : undefined;
    if (scope) values.push(...scope.values);
    const projectParameter = projectId && bind(projectId);
    const project = projectParameter && `i.project_id=${projectParameter}`;
    const person = personId ? '$' + values.push(personId) : undefined;
    const byPerson = (column: string) => person ? ` AND ${column}=${person}::uuid` : '';
    const {cursor: _cursor, limit: _limit, kind, personId: _person, ...filters} = input;
    const filtered = summaryFilters(filters, bind, () => projectZone(bind(actor.id)));
    const details = person ? '' : ',i.project_id,i.number,i.title';
    const wantsComments = kind===undefined || kind==='commented';
    const audience = wantsComments ? commentAudienceCte(bind(actor.id),projectParameter
      ? `SELECT ${projectParameter}::uuid AS project_id` : 'SELECT DISTINCT project_id FROM visible') + ',' : '';
    const commentFields = person && wantsComments ? ',NULL::text,NULL::text' : '';
    const active = 'i.deleted_at IS NULL AND i.archived_at IS NULL';
    const commentIssue = snapshot==='FALSE' || person ? 'SELECT * FROM selected i WHERE i.id=c.issue_id OFFSET 0' :
      `SELECT i.* FROM (
        SELECT i.* FROM issues i WHERE i.id=c.issue_id OFFSET 0
      ) i WHERE ${project} AND ${active} AND ${snapshot}${filtered}`;
    // The visible issue set below checks archive and deletion state. Keeping
    // those clauses here would let an unanalyzed creator query use the
    // unrelated partial project rank index to scan the entire issue set.
    const parts = {
      created: `SELECT i.id,i.id,i.creator_id,i.created_at,'created'${commentFields}${details}
        FROM ${person ? 'issues' : 'selected'} i WHERE i.creator_id IS NOT NULL${byPerson('i.creator_id')}`,
      updated: `SELECT h.id,h.issue_id,h.actor_id,h.created_at,'updated'${commentFields}${details}
        FROM issue_history h ${person ? '' : 'JOIN selected i ON i.id=h.issue_id'}
        WHERE h.actor_id IS NOT NULL AND ${sharedIssueChange}${byPerson('h.actor_id')}`,
      commented: `SELECT c.id,c.issue_id,c.author_id,c.created_at,'commented'${person ? ',c.visibility_kind,c.visibility_target' : details}
        FROM issue_comments c ${person ? 'WHERE true'+byPerson('c.author_id') : `JOIN selected i ON i.id=c.issue_id
          WHERE ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}`}`,
    };
    const stream = (kind ? [parts[kind]] : Object.values(parts)).join(' UNION ALL ');
    const eventColumns = 'event_id,issue_id,person_id,stamp,kind';
    // Materialize the authored event sources and resolve their readable issue
    // IDs once. PostgreSQL otherwise misestimates the join on freshly seeded
    // issues, opening the heap again for each event branch.
    const audienceFields = person && wantsComments ? ',visibility_kind,visibility_target' : '';
    const candidates = person ? `authored_events(${eventColumns}${audienceFields}) AS MATERIALIZED (${stream}),` : '';
    const parent = person && filters.parentId ? bind(filters.parentId) + '::uuid' : undefined;
    const candidateIds = 'SELECT DISTINCT issue_id FROM authored_events' + (parent ? ' UNION SELECT ' + parent : '');
    const available = scope ? `(${scope.sql}) i` : !person ? 'issues i' : `(${candidateIds}) candidate
      JOIN LATERAL (SELECT * FROM issues i WHERE i.id=candidate.issue_id
        AND ${active} OFFSET 0) i ON true`;
    const candidateFilter = person ? `i.id=ANY(ARRAY(${candidateIds}))` : '';
    const relevant = scope ? candidateFilter : snapshot;
    const scopeFilter = [project, relevant, !scope && !person && active].filter(Boolean).join(' AND ');
    const events = person ? `SELECT e.*,i.project_id,i.number,i.title FROM authored_events e
      JOIN selected i ON i.id=e.issue_id
      ${wantsComments ? `JOIN comment_audience ca ON ca.project_id=i.project_id
        WHERE (e.kind<>'commented' OR ${commentAudienceSql('e','ca.keys')})` : ''}` : stream;
    const shared = `WITH ${candidates}visible AS ${person || scope ? 'MATERIALIZED' : 'NOT MATERIALIZED'} (
          SELECT i.id,i.project_id,i.number,i.title,i.creator_id,i.created_at,i.updated_at,
            i.due_date,i.type_id,i.priority_id,i.assignee_id,i.parent_id,i.status_id,i.deleted_at,i.archived_at
          FROM ${available} ${scopeFilter ? 'WHERE ' + scopeFilter : ''}
        ),
        selected AS NOT MATERIALIZED (SELECT * FROM visible i WHERE true${filtered}),
        ${audience}`;
    const source = {
      sql: `${shared} events(${eventColumns}${audienceFields},project_id,number,title) AS (${events})
        SELECT e.event_id AS "eventId",e.issue_id AS "issueId",e.project_id AS "projectId",e.number,
          e.person_id AS "personId",e.title,e.kind,e.stamp AS "createdAt" FROM events e`,
      expand: `SELECT q."eventId",q."issueId",q."projectId",p.key || '-' || q.number AS key,q.title,
          jsonb_build_object('id',u.id,'name',u.name) AS person,q.kind,q."createdAt"
        FROM projects p CROSS JOIN users u WHERE p.id=q."projectId" AND u.id=q."personId"`,
      values,
      cursorContext: JSON.stringify(['views.activity', actor.id, projectId, personId, kind, filters]),
      constantSortColumns: kind ? ['kind'] : undefined,
      physicalNulls: {createdAt: 'first'} as const,
    };
    const result = person || kind==='commented' ? await this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (!person) {
        const {sql: _fallback,...page}=source;
        const preview=await queryPage<ActivityRecord>(this.db,{
          ...page,
          tupleCursor:true,
          partitioned: ({where,order,limit})=>`${shared} recent_comments AS MATERIALIZED (
            SELECT q.* FROM (
              SELECT c.id AS "eventId",c.created_at AS "createdAt",'commented'::text AS kind,c.issue_id,
                c.author_id AS "personId",c.visibility_kind,c.visibility_target FROM issue_comments c
            ) q${where} ORDER BY ${order} LIMIT (${limit}::int*64)
          ), readable_comments AS MATERIALIZED (
            SELECT c.* FROM recent_comments c WHERE ${commentAudienceSql('c','(SELECT keys FROM comment_audience)')}
          )
          SELECT q.* FROM (
            SELECT c."eventId",c."createdAt",c.kind,c."personId",c.issue_id AS "issueId",i.project_id AS "projectId",i.number,i.title
            FROM readable_comments c JOIN LATERAL (${commentIssue}) i ON true
          ) q ORDER BY ${order} LIMIT ${limit}`,
        },input,byRecency,client);
        if (preview.nextCursor) return preview;
      }
      // Small or sparse projects may need older matches outside the recent prefix.
      // Batch their issue join and the author's issue join in the same snapshot.
      await client.query('SET LOCAL enable_nestloop=off; SET LOCAL enable_mergejoin=off');
      return queryPage<ActivityRecord>(this.db, source, input, byRecency, client);
    }) : await queryPage<ActivityRecord>(this.db, source, input, byRecency);
    return {...result, items: result.items.map(({createdAt, eventId, ...item}) => ({
      ...item, id: item.kind + ':' + eventId, createdAt: createdAt.toISOString(),
      ...(item.kind === 'commented' && {commentId: eventId}),
    }))};
  }
}

@Controller('projects/:projectId/views')
@Require('issue.view', 'projectId')
export class ProjectViewsController {
  constructor(
    @Inject(ViewsActivity) private readonly activity: ViewsActivity,
    @Inject(ViewsSummary) private readonly summary: ViewsSummary,
  ) {}

  @Get('activity')
  @ApiResponse(pageResponse)
  projectActivity(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiQuery(viewsActivityQuerySchema) input: unknown) {
    return this.activity.page(req.actor, parse(viewsActivityQuerySchema, input), projectId);
  }

  @Get('summary')
  @ApiResponse(viewsSummarySchema)
  projectSummary(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiQuery(viewsSummaryQuerySchema) input: unknown) {
    return this.summary.read(req.actor, projectId, parse(viewsSummaryQuerySchema, input));
  }
}

@Controller('views')
@Require('views.personal.read')
export class PersonalActivityController {
  constructor(@Inject(ViewsActivity) private readonly activity: ViewsActivity) {}

  @Get('activity')
  @ApiResponse(pageResponse)
  read(@Req() req: ActorRequest, @ApiQuery(viewsActivityQuerySchema) input: unknown) {
    return this.activity.page(req.actor, parse(viewsActivityQuerySchema, input));
  }
}
