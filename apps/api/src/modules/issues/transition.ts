import { Inject, Injectable } from '@nestjs/common';
import { type Actor, type AppLocale, type Issue, type IssuePatch, type IssueStatus, type IssueTransition, type IssueStatusCategory, type IssueType } from '@taskcup/shared';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { assertProjectAcceptsIssues, assertIssueConfigNotMigrating} from '../../core/issue-configuration';
import {constantText, localeSql} from '../../core/issue-constant-text';
import { recordIssueChanges, type IssueChange } from './changes';
import {IssueFieldWrites, mergeTransitionChanges} from './field-writes';
import {IssueHierarchy} from './hierarchy';
import { issueMentionEvent } from './mention-people';
import { IssueReader, missingIssue, type FoundIssue, type IssueConnection } from './reader';

export type TransitionStatus = {id: string; category: IssueStatusCategory};

type Current = Omit<Issue, 'actions' | 'descriptionDocument'>;
// The issue columns that decide which transitions an actor may take.
export type TransitionSubject = Pick<Current, 'id' | 'projectId' | 'statusId' | 'typeId' | 'authorId' | 'assigneeId'>;
type PreviousStatus = Pick<Current,'id'|'projectId'|'statusId'|'resolvedAt'> & {status:Pick<IssueStatus,'category'>};
type WorkflowPlacement = {statuses: readonly IssueStatus[]; initialStatusId: string; approvalStatusIds?: ReadonlySet<string>};
export type ProjectStatusPlacement = {
  source: PreviousStatus;
  status: TransitionStatus;
  typeId: string;
  parentId: string | null;
  assigneeId: string | null;
  priorityId: string;
  securityLevelId: string | null;
};
export type TransitionOptions = {includeHidden?: boolean; readIssue?: () => Promise<Current>; filterAppChoices?: boolean};
export type TransitionChoice = IssueTransition & {transitionName?:string; requiredFields?:readonly string[]; notificationEventId?:string};

export type TransitionPostFunction = (context: {
  tx: Transaction;
  readIssue(): Promise<Current>;
  writeFields(patch: unknown): Promise<void>;
  applySecurityLevel(levelId: string | null): Promise<void>;
}) => Promise<IssueChange[] | void>;
export type TransitionAuthorization = {changes?: IssueChange[]; after?: TransitionPostFunction};
type TransitionWriteLocks = {version: number; assignment: boolean; security: boolean; regex?: boolean};

export interface TransitionPolicy {
  transitionWriteLocks?(projectId: string, statusId: string | undefined, client: IssueConnection): Promise<TransitionWriteLocks | undefined>;
  lockSchemeForUpdate?(projectId: string, client: IssueConnection): Promise<number | void>;
  lockInitialStatus?(projectId: string, type: IssueType, client: IssueConnection):
    Promise<{statusId: string | null; version: number; hasApprovals?: boolean}>;
  prefetchRegex?(issue: Current, statusId: string, actor: Actor, fields: IssuePatch, client: IssueConnection,
    options?: TransitionOptions): Promise<void>;
  onStatusChange?(issue: PreviousStatus, destination: TransitionStatus, client: IssueConnection): Promise<IssueChange[]>;
  onProjectStatusChanges?(placements: readonly ProjectStatusPlacement[], client: IssueConnection): Promise<ReadonlyMap<string,IssueChange[]>>;
  afterStatusEntry?(tx: Transaction, issue: {id: string; projectId: string; statusId: string},
    actor: Actor, initial: boolean): Promise<IssueChange[]>;
  afterTypePlacement?(tx: Transaction, projectId: string, issueIds: string[], fromTypeId: string, actor: Actor,
    statusChanged: ReadonlySet<string>, fromWorkflowId?: string): Promise<void>;
  beforeProjectDeparture?(tx: Transaction, issue: Current, actor: Actor): Promise<IssueChange[]>;
  afterIssueFields?(tx: Transaction, issue: Current, actor: Actor, fields: string[]): Promise<void>;
  statusForType?(issue: Current, typeId: string, client: IssueConnection): Promise<TransitionStatus | undefined>;
  mappingHasRules?(projectId: string, typeId: string, statusId: string, client: IssueConnection): Promise<boolean>;
  placement?(projectId: string, typeId: string, client: IssueConnection): Promise<WorkflowPlacement>;
  initialStatus(project: {id: string}, issueType: IssueType, client: IssueConnection, lockedStatusId?: string | null):
    string | null | Promise<string | null>;
  availableStatuses(
    issue: TransitionSubject, candidates: readonly IssueStatus[], actor: Actor, client: IssueConnection,
    options?: TransitionOptions,
  ): readonly TransitionChoice[] | Promise<readonly TransitionChoice[]>;
  authorize(
    issue: Omit<Issue, 'actions' | 'descriptionDocument'>, destination: IssueTransition, actor: Actor,
    fields: IssuePatch | undefined, client: IssueConnection, options?: TransitionOptions, tx?: Transaction,
  ): void | Promise<void | IssueChange[] | TransitionAuthorization>;
  closedRefusal?(issue: TransitionSubject, statusIds: readonly string[], actor: Actor, client: IssueConnection,
    options?: TransitionOptions): Promise<ApiError | undefined>;
  authorizeWorkflowOutcome?(
    issue: Current, destination: IssueTransition, actor: Actor, proof: string, client: IssueConnection, tx?: Transaction,
  ): Promise<IssueChange[] | TransitionAuthorization | undefined>;
}

const policies = new Map<IssueTransitionPolicy | undefined, TransitionPolicy>();
export function registerIssueTransitionPolicy(policy: TransitionPolicy, application?: IssueTransitionPolicy) {
  if (policies.has(undefined) || (application ? policies.has(application) : policies.size > 0))
    throw new Error('Issue transition policy already registered');
  policies.set(application, policy);
  return () => { if (policies.get(application) === policy) policies.delete(application); };
}

@Injectable()
export class IssueTransitionPolicy implements TransitionPolicy {
  private get policy() {
    return policies.get(this) ?? policies.get(undefined);
  }

  async transitionWriteLocks(projectId: string, statusId: string | undefined, client: IssueConnection) {
    return this.policy?.transitionWriteLocks?.(projectId, statusId, client);
  }

  async prefetchRegex(issue: Current, statusId: string, actor: Actor, fields: IssuePatch, client: IssueConnection,
    options?: TransitionOptions) {
    await this.policy?.prefetchRegex?.(issue, statusId, actor, fields, client, options);
  }

  async lockSchemeForUpdate(projectId: string, client: IssueConnection, expectedVersion?: number) {
    const version = await this.policy?.lockSchemeForUpdate?.(projectId, client);
    this.checkSchemeVersion(version, expectedVersion);
  }

  private checkSchemeVersion(version: number | void, expectedVersion?: number) {
    if (expectedVersion !== undefined && version !== expectedVersion)
      throw new ApiError(409, 'WORKFLOW_STALE', 'The published workflow changed during this transition');
  }

  async initialStatusForCreate(projectId: string, type: IssueType, client: IssueConnection, expectedVersion?: number) {
    const locked = await this.policy?.lockInitialStatus?.(projectId, type, client);
    if (locked) this.checkSchemeVersion(locked.version, expectedVersion);
    else await this.lockSchemeForUpdate(projectId, client, expectedVersion);
    // Keep initialStatus as the extension point while reusing the locked default.
    const statusId = await this.initialStatus({id: projectId}, type, client, locked?.statusId);
    return {statusId, hasApprovals: locked?.hasApprovals ?? Boolean(this.policy?.afterStatusEntry && !locked)};
  }

  async onStatusChange(issue: PreviousStatus, destination: TransitionStatus, client: IssueConnection) {
    return this.policy?.onStatusChange?.(issue, destination, client) ?? [];
  }

  async onProjectStatusChanges(placements: readonly ProjectStatusPlacement[], client: IssueConnection) {
    if (this.policy?.onProjectStatusChanges) return this.policy.onProjectStatusChanges(placements,client);
    const changes = new Map<string,IssueChange[]>();
    for (const {source,status} of placements) changes.set(source.id,await this.onStatusChange(source,status,client));
    return changes;
  }

  async afterStatusEntry(tx: Transaction, issue: {id: string; projectId: string; statusId: string}, actor: Actor, initial: boolean) {
    return this.policy?.afterStatusEntry?.(tx, issue, actor, initial) ?? [];
  }
  async afterTypePlacement(tx: Transaction, projectId: string, issueIds: string[], fromTypeId: string, actor: Actor,
    statusChanged: ReadonlySet<string>, fromWorkflowId?: string) {
    return this.policy?.afterTypePlacement?.(tx, projectId, issueIds, fromTypeId, actor, statusChanged, fromWorkflowId);
  }
  async beforeProjectDeparture(tx: Transaction, issue: Current, actor: Actor) {
    return this.policy?.beforeProjectDeparture?.(tx, issue, actor) ?? [];
  }
  async afterIssueFields(tx: Transaction, issue: Current, actor: Actor, fields: string[]) {
    return this.policy?.afterIssueFields?.(tx, issue, actor, fields);
  }
  statusForType(issue: Current, typeId: string, client: IssueConnection) {
    return this.policy?.statusForType?.(issue, typeId, client) ?? Promise.resolve(undefined);
  }

  async mappingHasRules(projectId: string, typeId: string, statusId: string, client: IssueConnection) {
    return await this.policy?.mappingHasRules?.(projectId, typeId, statusId, client) ?? false;
  }

  async placementForType(projectId: string, type: IssueType, client: IssueConnection): Promise<WorkflowPlacement> {
    if (this.policy?.placement) return this.policy.placement(projectId, type.id, client);
    const {rows: statuses} = await client.query<IssueStatus>(
      `SELECT id,name,category,color,position,is_default AS "isDefault"
       FROM issue_statuses WHERE project_id=$1 ORDER BY position,id`, [projectId],
    );
    const initialStatusId = await this.initialStatus({id:projectId}, type, client);
    if (!initialStatusId) throw new ApiError(404, 'NOT_FOUND', 'Initial issue status not found');
    return {statuses,initialStatusId};
  }

  async initialStatus(project: {id: string}, issueType: IssueType, client: IssueConnection, lockedStatusId?: string | null) {
    if (this.policy) return this.policy.initialStatus(project, issueType, client, lockedStatusId);
    const {rows: [initial]} = await client.query<{id: string}>(
      'SELECT id FROM issue_statuses WHERE project_id=$1 AND is_default', [project.id],
    );
    return initial?.id ?? null;
  }

  availableStatuses(
    issue: TransitionSubject, candidates: readonly IssueStatus[], actor: Actor, client: IssueConnection,
    options?: TransitionOptions,
  ) {
    return this.policy ? this.policy.availableStatuses(issue, candidates, actor, client, options) : candidates;
  }

  authorize(
    issue: Omit<Issue, 'actions' | 'descriptionDocument'>, destination: IssueTransition, actor: Actor,
    fields: IssuePatch | undefined, client: IssueConnection, options?: TransitionOptions, tx?: Transaction,
  ) {
    return this.policy?.authorize(issue, destination, actor, fields, client, options, tx);
  }

  // Why none of the statuses is reachable, when the reason is a rule over a field that the source closed.
  async closedRefusal(issue: TransitionSubject, statusIds: readonly string[], actor: Actor, client: IssueConnection, options?: TransitionOptions) {
    return this.policy?.closedRefusal?.(issue, statusIds, actor, client, options);
  }

  authorizeWorkflowOutcome(issue: Current, destination: IssueTransition, actor: Actor, proof: string, client: IssueConnection, tx?: Transaction) {
    if (!this.policy?.authorizeWorkflowOutcome)
      throw new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'No workflow outcome is available');
    return this.policy.authorizeWorkflowOutcome(issue, destination, actor, proof, client, tx);
  }
}

const statusCommand = (value:string) => value.trim().normalize('NFC').toLowerCase().replace(/\s+/g,'-');

@Injectable()
export class IssueStatusChanges {
  private readonly fieldWrites: IssueFieldWrites;
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueTransitionPolicy) private readonly policy: IssueTransitionPolicy,
    @Inject(IssueHierarchy) hierarchy: IssueHierarchy,
  ) { this.fieldWrites = new IssueFieldWrites(access, reader, hierarchy); }

  private async candidates(issue: Pick<TransitionSubject, 'projectId' | 'statusId'>, client: IssueConnection, locale?: AppLocale, includeAliases = false) {
    const name = constantText('s', localeSql(locale));
    const {rows} = await client.query<IssueStatus & {aliases?: string[]}>(
      `SELECT id,${name} AS name,category,color,position,is_default AS "isDefault"${includeAliases ? ",localization_constant_aliases('status',s.name,s.translations) AS aliases" : ""} FROM issue_statuses s
       WHERE project_id=$1 AND id<>$2 ORDER BY position,id`,
      [issue.projectId, issue.statusId],
    );
    return rows;
  }

  private async available(issue: TransitionSubject, actor: Actor, candidates: IssueStatus[], client: IssueConnection, options?: TransitionOptions): Promise<TransitionChoice[]> {
    const allowed = await this.policy.availableStatuses(issue, candidates, actor, client, options);
    const choices = new Map<string,TransitionChoice>(allowed.map((choice) => [choice.id, choice]));
    return candidates.flatMap(status => {
      const choice = choices.get(status.id);
      return choice ? [{...status, screen:choice.screen, transitionName:choice.transitionName,
        requiredFields:choice.requiredFields, notificationEventId:choice.notificationEventId}] : [];
    });
  }

  async forIssue(actor:Actor,key:string,options:{includeWorkflowMetadata?:boolean;client?:IssueConnection}={}):Promise<TransitionChoice[]> {
    const {client=this.db.pool,includeWorkflowMetadata=false}=options;
    const {id:issueId,projectId}=await this.reader.find(actor,{key},client);
    return this.forScope(actor,{projectId,issueId},includeWorkflowMetadata,client);
  }

  // The caller has resolved a readable issue. Only the columns the workflow decides on are read:
  // the issue card is assembled only when a workflow condition or guard of a reachable transition needs it.
  async forScope(actor: Actor, {projectId, issueId}: {projectId: string; issueId: string}, includeWorkflowMetadata = false, client:IssueConnection=this.db.pool) {
    const {rows: [issue]} = await client.query<TransitionSubject>(
      // The primary key alone selects the row: with stale statistics the state predicates chose a partial index.
      `WITH target AS MATERIALIZED (
         SELECT id,project_id,status_id,type_id,author_id,assignee_id,deleted_at,archived_at FROM issues WHERE id=$1
       )
       SELECT id,project_id AS "projectId",status_id AS "statusId",type_id AS "typeId",author_id AS "authorId",
         assignee_id AS "assigneeId" FROM target
       WHERE project_id=$2 AND deleted_at IS NULL AND archived_at IS NULL`,
      [issueId, projectId],
    );
    if (!issue) throw missingIssue();
    if (!(await this.access.can(actor, 'issue.transition', {projectId, issueId}, client))) return [];
    const readIssue = () => this.reader.find(actor, {id: issueId}, client);
    const available = await this.available(issue, actor, await this.candidates(issue, client, actor.language), client, {readIssue});
    if (includeWorkflowMetadata) return available;
    return available.map(
      ({transitionName:_name,requiredFields:_required,notificationEventId:_event,...status}) => status,
    );
  }

  async forRestIssue(actor:Actor, selector:{key:string}|{id:string}) {
    const client = this.db.pool;
    const issue = await this.reader.find(actor, selector, client);
    if (!(await this.access.can(actor, 'issue.transition', {projectId: issue.projectId, issueId: issue.id}, client))) return [];
    return this.available(issue, actor, await this.candidates(issue, client, actor.language), client);
  }

  // Why the transition a person asked for by the name of its status is not there, when the source closed the field it depends on.
  async namedRefusal(actor:Actor, selector:{id:string}, name:string) {
    const client = this.db.pool;
    const issue = await this.reader.find(actor,selector,client);
    const wanted = (await this.candidates(issue, client, undefined, true))
      .filter(status => [status.name, ...(status.aliases ?? [])].some(value => statusCommand(value) === statusCommand(name)));
    return this.policy.closedRefusal(issue, wanted.map(({id}) => id), actor, client);
  }

  async named(actor:Actor, issue:Current, name:string, client:IssueConnection) {
    if (!(await this.access.can(actor,'issue.transition',{projectId:issue.projectId,issueId:issue.id},client)))
      return;
    const statuses = await this.candidates(issue, client, undefined, true);
    const aliases = new Map(statuses.map(status => [status.id, status.aliases ?? [status.name]]));
    const candidates = await this.available(issue, actor, statuses.map(({aliases: _aliases, ...status}) => status), client);
    const requested = statusCommand(name);
    if (!requested) return;
    const names = (candidate: TransitionChoice) => [
      ...(candidate.transitionName ? [candidate.transitionName] : []), ...(aliases.get(candidate.id) ?? []),
    ].map(statusCommand);
    const exact = candidates.filter(candidate => names(candidate).includes(requested));
    const choices = exact.length ? exact : candidates.filter(candidate => names(candidate).some(value => value.startsWith(requested + '-')));
    if (choices.length===1) return choices[0];
  }

  async prepare(tx: Transaction, current: Current, statusId: string, actor: Actor, options?: TransitionOptions) {
    await this.access.requireProject(actor, 'issue.transition', current.projectId, tx.client, current.id);
    if (current.statusId === statusId) return;
    const candidates = await this.candidates(current, tx.client);
    const status = candidates.find(({id}) => id === statusId);
    if (!status) throw new ApiError(404, 'NOT_FOUND', 'Issue status not found');
    const available = await this.available(current, actor, [status], tx.client, options);
    const choice = available.find(({id}) => id === statusId);
    if (!choice) throw await this.policy.closedRefusal(current, [statusId], actor, tx.client, options)
      ?? new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'This issue cannot transition to that status');
    return choice;
  }

  async authorize(tx: Transaction, current: Current, status: IssueTransition, actor: Actor, fields?: IssuePatch, options?: TransitionOptions) {
    await assertIssueConfigNotMigrating(tx.client, current.projectId, 'typeId', current.typeId);
    const effects = await this.policy.authorize(current, status, actor, fields, tx.client, options, tx);
    const {changes = [], after} = Array.isArray(effects) ? {changes: effects, after: undefined} : effects ?? {};
    return {changes, after};
  }

  async applyWorkflowOutcome(tx: Transaction, current: FoundIssue, status: IssueTransition, actor: Actor, proof: string) {
    await assertIssueConfigNotMigrating(tx.client, current.projectId, 'typeId', current.typeId);
    const authorized = await this.policy.authorizeWorkflowOutcome(current, status, actor, proof, tx.client, tx);
    const {changes = [], after} = Array.isArray(authorized) ? {changes: authorized, after: undefined} : authorized ?? {};
    changes.push(...await this.writeStatus(tx, current, status));
    const effects = after && await this.fieldWrites.runPostFunctions(tx, actor, current, after);
    changes.push(...(effects?.changes ?? []), ...await this.policy.afterStatusEntry(tx, {...current, statusId: status.id}, actor, false));
    return effects ? mergeTransitionChanges(changes) : changes;
  }

  async emitNotification(tx: Transaction, issue: Current, actor: Actor, eventId: string) {
    if ((await tx.client.query(
      'SELECT id FROM notification_custom_events WHERE id=$1 AND NOT archived FOR SHARE', [eventId],
    )).rowCount) tx.publish({type:'notification.event.emitted',
      payload:{projectId:issue.projectId,issueId:issue.id,actorId:actor.id,eventId}});
  }

  async writeStatus(tx: Transaction, issue: Current, status: TransitionStatus) {
    const effects = await this.policy.onStatusChange(issue, status, tx.client);
    const {rows: [updated]} = await tx.client.query<{resolvedAt: Date | null}>(
      `UPDATE issues SET status_id=$2,updated_at=clock_timestamp(),
        resolved_at=CASE WHEN $3='done' THEN coalesce(resolved_at,clock_timestamp()) ELSE NULL END
       WHERE id=$1 RETURNING resolved_at AS "resolvedAt"`,
      [issue.id, status.id, status.category],
    );
    const changes: IssueChange[] = [...effects];
    if (issue.statusId !== status.id) changes.push({field: 'statusId', before: issue.statusId, after: status.id});
    const resolvedAt = updated!.resolvedAt?.toISOString() ?? null;
    if (issue.resolvedAt !== resolvedAt)
      changes.push({field: 'resolvedAt', before: issue.resolvedAt, after: resolvedAt});
    return changes;
  }

  // The project archive worker resolves all source references against the
  // installed workflow before it requests this initial status placement.
  restoreInitialIssues(tx:Transaction, source:string, values:readonly unknown[]) {
    return tx.client.query(`
      INSERT INTO issues(id,project_id,number,title,description,type_id,status_id,priority_id,
        author_id,assignee_id,labels,due_date,parent_id,security_level_id,created_at,updated_at,resolved_at,
        board_sprint_id,board_rank_override,story_points,unchecked_mentions,resolution_id)
      ${source}`,[...values]);
  }

  async reserveProjectNumbers(projectId: string, count: number) {
    const pool = this.db.pool;
    // Reservation uses a separate, autocommitted statement. If no connection
    // is available, allocate in the move transaction instead of waiting on it.
    if (pool.waitingCount || (!pool.idleCount && pool.totalCount>=(pool.options.max ?? 10))) return;
    const {rows:[range]} = await pool.query<{previous:number}>(
      `UPDATE issue_counters SET last_number=last_number+$2
       WHERE project_id=$1 RETURNING last_number-$2 AS previous`,[projectId,count],
    );
    if (!range) throw new ApiError(404,'NOT_FOUND','Project not found');
    return range.previous;
  }

  async placeInProject(tx: Transaction, projectId: string, placements: ProjectStatusPlacement[], reservedBefore?: number) {
    await assertProjectAcceptsIssues(tx.client, projectId);
    const rows: Array<Omit<ProjectStatusPlacement,'source'|'status'> & {id: string; statusId: string; done: boolean; position: number}> = [];
    const changes = new Map<string, IssueChange[]>();
    const effects = await this.policy.onProjectStatusChanges(placements,tx.client);
    for (const {source, status, ...target} of placements) {
      rows.push({...target,id:source.id,statusId:status.id,done:status.category==='done',position:rows.length});
      changes.set(source.id,[
        ...effects.get(source.id) ?? [],
        {field:'statusId',before:source.statusId,after:status.id},
      ]);
    }
    // Cross-project keys reference the destination project in the same statement.
    // Updating the parent and subtasks together also preserves their composite foreign key.
    const {rows:updated} = await tx.client.query<{id: string; resolvedAt: Date | null}>(
      `WITH target AS (
        SELECT * FROM jsonb_to_recordset($2::jsonb) x(id uuid,"statusId" uuid,"typeId" uuid,
          "parentId" uuid,"assigneeId" uuid,"priorityId" uuid,"securityLevelId" uuid,done boolean,position integer)
      ), counter AS (
        UPDATE issue_counters SET last_number=last_number+$3
        WHERE project_id=$1 AND $6::integer IS NULL RETURNING last_number-$3 AS previous
      ), reserved AS (
        SELECT previous FROM counter
        UNION ALL
        SELECT $6::integer WHERE $6::integer IS NOT NULL
      ), numbered AS (
        SELECT target.*,previous+position+1 AS number
        FROM target CROSS JOIN reserved
      )
      UPDATE issues i SET project_id=$1,number=x.number,type_id=x."typeId",status_id=x."statusId",
        parent_id=x."parentId",assignee_id=x."assigneeId",priority_id=x."priorityId",
        security_level_id=x."securityLevelId",board_rank_override=NULL,board_sprint_id=NULL,
        resolved_at=CASE WHEN x.done THEN coalesce(i.resolved_at,statement_timestamp()) END,
        updated_at=statement_timestamp()
      FROM numbered x WHERE i.id=x.id AND i.project_id=$4 AND i.id=ANY($5::uuid[])
      RETURNING i.id,i.resolved_at AS "resolvedAt"`,
      [projectId,JSON.stringify(rows),rows.length,placements[0]!.source.projectId,rows.map(row=>row.id),reservedBefore ?? null],
    );
    if (updated.length !== placements.length)
      throw new ApiError(409,'ISSUE_MOVE_STALE','Work items changed while preparing the move');
    const dates = new Map(updated.map(({id,resolvedAt}) => [id,resolvedAt?.toISOString() ?? null]));
    for (const {source} of placements) {
      const resolvedAt = dates.get(source.id)!;
      if (resolvedAt !== source.resolvedAt)
        changes.get(source.id)!.push({field:'resolvedAt',before:source.resolvedAt,after:resolvedAt});
    }
    return changes;
  }

  async record(tx: Transaction, issue: Pick<Current, 'id' | 'projectId'>, actor: Actor, changes: IssueChange[],
    {mentionIds, destination}: {mentionIds?: string[]; destination?: TransitionStatus} = {}) {
    if (!changes.length) return;
    await recordIssueChanges(tx, issue, actor.id, changes);
    const references = new Map<string, Set<string>>();
    for (const {field, referenceProjectId} of changes) {
      if (!referenceProjectId) continue;
      const projects = references.get(field) ?? new Set<string>();
      projects.add(referenceProjectId);
      references.set(field, projects);
    }
    const description = changes.find(({field}) => field === 'description');
    const status = changes.find(({field}) => field === 'statusId');
    const resolvedAt = changes.find(({field}) => field === 'resolvedAt');
    const category = !status || resolvedAt ? undefined : destination && destination.id === status.after
      ? destination.category : (await tx.client.query<{category: IssueStatusCategory}>(
        'SELECT category FROM issue_statuses WHERE id=$1', [status.after],
      )).rows[0]?.category;
    const notificationTransition = status && (resolvedAt ? (resolvedAt.after === null ? 'reopened' : 'resolved')
      : category === 'done' ? 'closed' : undefined);
    tx.publish({
      type: 'issue.updated',
      payload: {
        projectId: issue.projectId, issueId: issue.id, actorId: actor.id,
        fields: [...new Set(changes.map(({field}) => field))],
        ...(references.size && {fieldProjects: Object.fromEntries([...references].map(([field, ids]) => [field, [...ids]]))}),
        ...(notificationTransition && {notificationTransition}),
        ...(description && await issueMentionEvent(description.after,description.before,{
          actor,client:tx.client,access:this.access,
        },mentionIds)),
      },
    });
  }
}

export interface StatusPlacement {
  typeId: string;
  fromId: string;
  toId: string;
  done: boolean;
  leavesDone: boolean;
}

// Called by the workflow publisher after it locks and authorizes the project scheme.
// Include archived issues so all status references remain valid after publication.
export async function migrateIssueStatuses(
  tx: Transaction, projectId: string, actorId: string, placements: StatusPlacement[], issueIds?: string[], collect = false,
) {
  if (!placements.length) return [];
  const {rows} = await tx.client.query<{id: string; statusId: string}>(
    `WITH placements AS (
       SELECT * FROM jsonb_to_recordset($2::jsonb) AS p("typeId" uuid,"fromId" uuid,"toId" uuid,done boolean,"leavesDone" boolean)
     ), affected AS MATERIALIZED (
       SELECT i.id, i.status_id AS old_status, i.resolved_at AS old_date,
              i.workflow_resolution AS old_resolution, i.resolution_id, p."toId" AS target, p.done, p."leavesDone"
       FROM issues i JOIN placements p ON i.type_id=p."typeId" AND i.status_id=p."fromId"
       WHERE i.project_id=$1 ${issueIds ? 'AND i.id=ANY($4::uuid[])' : ''}
     ), moved AS (
       UPDATE issues i SET status_id=a.target, updated_at=statement_timestamp(),
         resolved_at=CASE WHEN a.done THEN coalesce(a.old_date,statement_timestamp()) END,
         resolution_id=CASE WHEN NOT a."leavesDone" THEN a.resolution_id END
       FROM affected a WHERE i.id=a.id
       RETURNING i.id, a.old_status, i.status_id, a.old_date, i.resolved_at, a.old_resolution, i.workflow_resolution
     ), history AS (
       INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
       SELECT m.id,$3,v.field,coalesce(v.before,'null'::jsonb),coalesce(v.after,'null'::jsonb)
       FROM moved m CROSS JOIN LATERAL (VALUES
         ('statusId', to_jsonb(m.old_status), to_jsonb(m.status_id)),
         ('resolvedAt', to_jsonb(to_char(m.old_date AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
                        to_jsonb(to_char(m.resolved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))),
         ('resolution', to_jsonb(m.old_resolution), to_jsonb(m.workflow_resolution))
       ) AS v(field,before,after) WHERE v.before IS DISTINCT FROM v.after
     )
     SELECT id,status_id AS "statusId" FROM moved WHERE old_status<>status_id AND ${collect ? 'true' : 'false'}`,
    [projectId, JSON.stringify(placements), actorId, ...(issueIds ? [issueIds] : [])],
  );
  return rows;
}

export async function writeWorkflowResolution(client: IssueConnection, issueId: string, resolutionId: string | null) {
  const {rows: [changed]} = await client.query<{before: string | null; after: string | null}>(
    `UPDATE issues i SET resolution_id=$2 FROM
       (SELECT id,workflow_resolution FROM issues WHERE id=$1 AND resolution_id IS DISTINCT FROM $2::uuid) previous
     WHERE i.id=previous.id RETURNING previous.workflow_resolution AS before,i.workflow_resolution AS after`,
    [issueId, resolutionId],
  );
  return changed && {field: 'resolution', ...changed};
}
