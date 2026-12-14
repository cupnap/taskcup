import {Inject, Injectable} from '@nestjs/common';
import {goalScoreStatus,scoredGoalStatuses} from '@taskcup/shared';
import type {Actor, Goal, GoalCreate, GoalHistoryEntry, GoalHomeFeedItem, GoalHomeProject, GoalOption, GoalPage, GoalPatch, GoalScheduleSettings, GoalUpdate, GoalUpdateInput, GoalUpdatePatch, IssueSearchResult, Page} from '@taskcup/shared';
import {AccessService, ApiError, Database, resourceNotFound, visibleIssues, type Transaction} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {admittedAccount, registeredPerson} from '../../core/selectable-people';
import {readSiteSetting} from '../../core/site-settings';
import {byName, queryPage} from '../../core/pagination';
import type {IssueConnection} from '../issues';
import {readableGoalProjects} from './issue-links';
import {admitsHomeProjects, homeProjectVisibility} from './home-project-access';

const goalFields = `id, project_id AS "projectId", name, description, parent_id AS "parentId",
  owner_id AS "ownerId", status, score::float8, target_date::text AS "targetDate",
  to_char(archived_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt", version`;
const updateFields = `id,project_id AS "projectId",goal_id AS "goalId",author_id AS "authorId",
  status,score::float8,body,created_at AS "createdAt",updated_at AS "updatedAt",version`;
type PageInput = {limit: number; cursor?: string};
type UpdateRow = Omit<GoalUpdate, 'createdAt' | 'updatedAt'> & {createdAt: Date; updatedAt: Date | null};
type HomeFeedRow = UpdateRow & Pick<GoalHomeFeedItem, 'projectName' | 'goalName'> & {homeProject: boolean};
const newest = {keys: [{column: 'createdAt', direction: 'desc'}], id: {column: 'id', direction: 'desc'}} as const;
const historicalFields = ['name', 'ownerId', 'parentId', 'targetDate', 'status', 'score', 'archivedAt'] as const;
const goalArchived = () => new ApiError(409, 'GOAL_ARCHIVED', 'Restore the goal before changing its updates');

@Injectable()
export class Goals {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async updateSettings(client: IssueConnection = this.db.pool) {
    const {rows:[settings]} = await client.query<Pick<GoalScheduleSettings,'scoreMode'>>(
      'SELECT score_mode AS "scoreMode" FROM goal_schedule_settings WHERE singleton',
    );
    return settings!;
  }

  private async statusValues(client: IssueConnection, goal: Goal | null, input: GoalUpdateInput, previous?: number | null) {
    const {status} = input;
    if (!goal) {
      if (input.score != null) throw new ApiError(400,'GOAL_SCORE_ONLY','Only goal updates can have a score');
      return {status,score:null};
    }
    if ((await this.updateSettings(client)).scoreMode === 'simple') {
      if (input.score != null) throw new ApiError(400,'GOAL_SCORE_DISABLED','The site uses simple goal statuses');
      return {status,score:null};
    }
    const score = input.score === undefined ? previous ?? null : input.score;
    if (score == null && scoredGoalStatuses.some(value => value === status))
      throw new ApiError(400,'GOAL_SCORE_REQUIRED','Choose a goal score');
    return {status:score == null ? status : goalScoreStatus(score),score};
  }

  async visibleProject(actor: Actor, projectId: string) {
    await this.access.requireProject(actor, 'project.view', projectId, this.db.pool, undefined, 'read');
    return projectId;
  }

  private async withNames<T>(items: T[], person: (row: T) => string, client: IssueConnection = this.db.pool) {
    if (!items.length) return new Map<string, string>();
    const {rows} = await client.query<{id: string; name: string}>(
      `SELECT u.id,u.name FROM users u WHERE u.id=ANY($1::uuid[]) AND ${registeredPerson('u')}`,
      [[...new Set(items.map(person))]],
    );
    return new Map(rows.map(({id, name}) => [id, name]));
  }

  async get(projectId: string, id: string, client: IssueConnection = this.db.pool, lock = false) {
    const {rows: [goal]} = await client.query<Goal>(
      `SELECT ${goalFields} FROM project_goals WHERE project_id=$1 AND id=$2${lock ? ' FOR NO KEY UPDATE' : ''}`,
      [projectId, id],
    );
    if (!goal) throw resourceNotFound();
    return this.withOwnerName(goal, client);
  }

  private async withOwnerName(goal: Goal, client: IssueConnection) {
    const names = await this.withNames([goal], row => row.ownerId, client);
    return {...goal, ownerName: names.get(goal.ownerId)};
  }

  async list(projectId: string, page: GoalPage) {
    const values = [projectId];
    const parent = page.parentId ? ' AND parent_id=$' + values.push(page.parentId) : '';
    const search = page.q ? ' AND strpos(lower(name),lower($' + values.push(page.q) + '))>0' : '';
    const result = await queryPage<Goal>(this.db, {
      sql: `SELECT ${goalFields} FROM project_goals WHERE project_id=$1${parent}${search}`, values,
    }, page, byName);
    const names = await this.withNames(result.items, row => row.ownerId);
    return {...result, items: result.items.map(goal => ({...goal, ownerName: names.get(goal.ownerId)}))};
  }

  options(actor: Actor, page: PageInput & {q?: string}) {
    const visible = readableGoalProjects(this.access, actor);
    const values: unknown[] = [...visible.values];
    const search = page.q ? ' AND strpos(lower(g.name),lower($' + values.push(page.q) + '))>0' : '';
    return queryPage<GoalOption & Pick<Goal, 'projectId' | 'status'> & {projectName: string}>(this.db, {
      sql: `SELECT g.id,g.name,g.status,g.project_id AS "projectId",p.name AS "projectName"
        FROM project_goals g JOIN (${visible.sql}) allowed ON allowed.id=g.project_id
        JOIN projects p ON p.id=allowed.id WHERE g.archived_at IS NULL${search}`, values,
    }, page, byName);
  }

  async projects(actor: Actor, page: PageInput & {q?: string}): Promise<Page<GoalHomeProject>> {
    const allowed = readableGoalProjects(this.access, actor);
    const values: unknown[] = [...allowed.values];
    const search = page.q ? 'WHERE strpos(lower(p.name),lower($' + values.push(page.q) + '))>0' : '';
    const result = await queryPage<Pick<GoalHomeProject, 'id' | 'key' | 'name'>>(this.db, {
      sql: `SELECT p.id,p.key,p.name FROM (${allowed.sql}) allowed JOIN projects p ON p.id=allowed.id ${search}`,
      values,
    }, page, byName);
    if (!result.items.length) return {...result, items: []};
    const {rows} = await this.db.pool.query<Omit<GoalHomeProject, 'key' | 'name' | 'lastUpdateAt'> & {lastUpdateAt: Date | null}>(`
      SELECT scope.id,coalesce(u.status,'pending') AS status,u.created_at AS "lastUpdateAt",f.user_id IS NOT NULL AS following
      FROM unnest($1::uuid[]) scope(id)
      LEFT JOIN goal_project_followers f ON f.project_id=scope.id AND f.user_id=$2 AND f.following
      LEFT JOIN LATERAL (
        SELECT status,created_at FROM goal_status_updates WHERE project_id=scope.id AND goal_id IS NULL
        ORDER BY created_at DESC,id DESC LIMIT 1
      ) u ON true`, [result.items.map(project => project.id), actor.id]);
    const recent = new Map(rows.map(({id, ...row}) => [id, row]));
    return {...result, items: result.items.map(project => {
      const update = recent.get(project.id)!;
      return {...project, ...update, lastUpdateAt: update.lastUpdateAt?.toISOString() ?? null};
    })};
  }

  async linkedIssues(actor: Actor, projectId: string, goalId: string, page: PageInput) {
    await this.get(projectId, goalId);
    const allowed = visibleIssues(this.access, actor);
    return queryPage<IssueSearchResult>(this.db, {
      sql: `SELECT i.id,p.key || '-' || i.number AS key,i.project_id AS "projectId",i.title
        FROM goal_issue_links l JOIN (${allowed.sql}) i ON i.id=l.issue_id JOIN projects p ON p.id=i.project_id
        WHERE l.goal_id=$${allowed.values.length + 1}`, values: [...allowed.values, goalId],
    }, page, {keys: [], id: {column: 'id'}});
  }

  async history(projectId: string, goalId: string, page: PageInput): Promise<Page<GoalHistoryEntry>> {
    await this.get(projectId, goalId);
    const result = await queryPage<Omit<GoalHistoryEntry, 'createdAt'> & {createdAt: Date}>(this.db, {
      sql: 'SELECT id,actor_id AS "actorId",created_at AS "createdAt",changes FROM goal_history WHERE goal_id=$1',
      values: [goalId],
    }, page, newest);
    const references = (field: 'ownerId' | 'parentId') => result.items.flatMap(entry =>
      entry.changes.flatMap(change => change.field === field
        ? [change.before, change.after].filter((id): id is string => typeof id === 'string') : []));
    const names = await this.withNames([...result.items.map(row => row.actorId), ...references('ownerId')], id => id);
    const parents = references('parentId');
    const parentNames = new Map(parents.length ? (await this.db.pool.query<{id: string; name: string}>(
      'SELECT id,name FROM project_goals WHERE project_id=$1 AND id=ANY($2::uuid[])', [projectId, parents],
    )).rows.map(row => [row.id, row.name]) : []);
    return {...result, items: result.items.map(entry => ({...entry, actorName: names.get(entry.actorId),
      createdAt: entry.createdAt.toISOString(), changes: entry.changes.map(change => {
        const labels = change.field === 'parentId' ? parentNames : change.field === 'ownerId' ? names : undefined;
        return labels ? {...change, beforeLabel: typeof change.before === 'string' ? labels.get(change.before) : undefined,
          afterLabel: typeof change.after === 'string' ? labels.get(change.after) : undefined} : change;
      })}))};
  }

  private async recordGoalChanges(client: IssueConnection, actorId: string, goal: Goal, next: Goal) {
    const diff = historicalFields
      .filter(field => goal[field] !== next[field])
      .map(field => ({field, before: goal[field], after: next[field]}));
    if (diff.length) await client.query('INSERT INTO goal_history(goal_id,actor_id,changes) VALUES($1,$2,$3::jsonb)',
      [goal.id, actorId, JSON.stringify(diff)]);
  }

  private statusPage<T>(read: (client: IssueConnection) => Promise<T>) {
    return this.db.transaction(async ({client}) => {
      // Immediately after an import, PostgreSQL can underestimate a stream
      // and sort its entire bitmap scan instead of seeking the ordered index.
      await client.query('SET LOCAL enable_sort=off');
      return read(client);
    });
  }

  async home(actor: Actor, page: PageInput): Promise<Page<GoalHomeFeedItem>> {
    const allowed = readableGoalProjects(this.access, actor, 'SELECT project_id FROM taskcup_followed');
    const user = '$' + (allowed.values.length + 1);
    const admin = '$' + (allowed.values.length + 2);
    const separateProjects = admitsHomeProjects(actor);
    const result = await this.statusPage(client => queryPage<HomeFeedRow>(this.db, {
      with: `WITH taskcup_followed AS MATERIALIZED (
        SELECT f.project_id,NULL::uuid AS goal_id,'project'::text AS kind FROM goal_project_followers f
        WHERE f.user_id=${user} AND f.following
        UNION ALL
        SELECT g.project_id,g.id,'goal' FROM goal_followers f JOIN project_goals g ON g.id=f.goal_id
        WHERE f.user_id=${user} AND f.following
      ), visible AS MATERIALIZED (${allowed.sql}), followed AS MATERIALIZED (
        SELECT f.* FROM taskcup_followed f JOIN visible ON visible.id=f.project_id
        ${separateProjects ? `UNION ALL
        SELECT p.id,NULL::uuid,'home' FROM goal_home_project_followers f JOIN goal_home_projects p ON p.id=f.home_project_id
        WHERE f.user_id=${user} AND f.following AND ${homeProjectVisibility('p',user,admin)}
        ` : ''}
      )`,
      cursorContext: 'goals.followedFeed',
      tupleCursor: true,
      partitioned: ({where, order, limit}) => {
        const branches = [
          `goal_status_updates WHERE f.kind='project' AND project_id=f.project_id AND goal_id IS NULL`,
          `goal_status_updates WHERE f.kind='goal' AND project_id=f.project_id AND goal_id=f.goal_id`,
          ...(separateProjects ? [`goal_home_project_updates WHERE f.kind='home' AND home_project_id=f.project_id`] : []),
        ];
        const seek = (streams: string, take: string, bounded = false) => `SELECT f.project_id,f.goal_id,f.kind,head.*
          FROM ${streams} f${bounded ? ' CROSS JOIN cutoff edge' : ''} CROSS JOIN LATERAL (${branches.map(branch => `(
            SELECT q.* FROM (SELECT id,created_at AS "createdAt" FROM ${branch}) q
            ${where}${bounded ? `${where ? ' AND' : ' WHERE'} ROW(q."createdAt",q.id) >= ROW(edge.stamp,edge.id)` : ''}
            ORDER BY ${order} LIMIT ${take}
          )`).join(' UNION ALL ')}) head`;
        // A stream can contribute to the page only if its first eligible update
        // ranks among the page's newest heads. A full set of heads also gives an
        // inclusive lower bound for each index seek. Read bodies after merging.
        return `WITH newest_streams AS MATERIALIZED (
            SELECT q.* FROM (${seek('followed','1')}) q ORDER BY ${order} LIMIT ${limit}
          ), cutoff AS MATERIALIZED (
            SELECT coalesce(head."createdAt",'-infinity'::timestamptz) AS stamp,
              coalesce(head.id,'00000000-0000-0000-0000-000000000000'::uuid) AS id
            FROM (SELECT 1) seed LEFT JOIN LATERAL (
              SELECT id,"createdAt" FROM newest_streams
              WHERE (SELECT count(*) FROM newest_streams)=${limit}
              ORDER BY "createdAt",id LIMIT 1
            ) head ON true
          ), page_keys AS MATERIALIZED (
            SELECT q.* FROM (${seek('newest_streams',limit,true)}) q ORDER BY ${order} LIMIT ${limit}
          )
          SELECT u.*,p.name AS "projectName",g.name AS "goalName",false AS "homeProject"
          FROM page_keys k JOIN projects p ON p.id=k.project_id
          LEFT JOIN project_goals g ON g.id=k.goal_id
          CROSS JOIN LATERAL (SELECT ${updateFields} FROM goal_status_updates WHERE id=k.id LIMIT 1) u
          WHERE k.kind<>'home'${separateProjects ? `
          UNION ALL
          SELECT u.*,p.name AS "projectName",NULL::text AS "goalName",true AS "homeProject"
          FROM page_keys k JOIN goal_home_projects p ON p.id=k.project_id
          CROSS JOIN LATERAL (
            SELECT id,home_project_id AS "projectId",NULL::uuid AS "goalId",author_id AS "authorId",status,
              NULL::float8 AS score,body,created_at AS "createdAt",updated_at AS "updatedAt",version
            FROM goal_home_project_updates WHERE id=k.id LIMIT 1
          ) u WHERE k.kind='home'` : ''}`;
      },
      values: [...allowed.values, actor.id, ...(separateProjects ? [actor.sysadmin] : [])],
    }, page, newest, client));
    return {...result, items: (await this.formatUpdates(result.items)).map(({homeProject,...row}) =>
      homeProject ? {...row,homeProject:true as const} : row)};
  }

  private mutate<T>(actor: Actor, projectId: string, action: 'goals.manage' | 'goals.edit' | 'goals.publish' | 'goals.follow',
    work: (tx: Transaction) => Promise<T>) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client, 'shared');
      await this.access.requireProject(actor, 'project.view', projectId, tx.client, undefined, 'read');
      if (!await this.access.can(actor, 'goals.view', {projectId}, tx.client, 'read')) throw resourceNotFound();
      await this.access.requireProject(actor, action, projectId, tx.client);
      return work(tx);
    });
  }

  private async validateOwner(client: IssueConnection, projectId: string, ownerId: string) {
    const {rows: [owner]} = await client.query<{id: string; sysadmin: boolean}>(
      `SELECT u.id,u.sysadmin FROM users u WHERE u.id=$1 AND ${admittedAccount('u')} FOR SHARE OF u`, [ownerId],
    );
    if (!owner || !await this.access.can({...owner, sessionId: ''}, 'goals.view', {projectId}, client, 'read')) throw resourceNotFound();
  }

  private async validateParent(client: IssueConnection, projectId: string, parentId: string, id?: string) {
    const {rows: [result]} = await client.query<{exists: boolean; archived: boolean; cycle: boolean; depth: number}>(`
      WITH RECURSIVE ancestors AS (
        SELECT id,parent_id,1 AS depth FROM project_goals WHERE project_id=$1 AND id=$2
        UNION ALL
        SELECT g.id,g.parent_id,a.depth+1 FROM ancestors a
        JOIN project_goals g ON g.project_id=$1 AND g.id=a.parent_id WHERE a.depth<=100
      )
      SELECT count(*)>0 AS exists,coalesce(bool_or(id=$3),false) AS cycle,coalesce(max(depth),0) AS depth,
        EXISTS (SELECT FROM project_goals WHERE project_id=$1 AND id=$2 AND archived_at IS NOT NULL) AS archived
      FROM ancestors`,
    [projectId, parentId, id ?? null]);
    if (!result?.exists) throw resourceNotFound();
    if (result.archived) throw new ApiError(409, 'GOAL_ARCHIVED', 'Choose an active parent goal');
    if (result.cycle || result.depth > 100)
      throw new ApiError(409, 'GOAL_HIERARCHY_CONFLICT', 'This parent would create a cycle or exceed the hierarchy depth limit');
  }

  private lockHierarchy(client: IssueConnection, projectId: string) {
    return client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.goals.tree:' || $1::uuid::text, 0))", [projectId]);
  }

  create(actor: Actor, projectId: string, input: GoalCreate) {
    return this.mutate(actor, projectId, 'goals.manage', async tx => {
      const ownerId = input.ownerId ?? actor.id;
      await this.validateOwner(tx.client, projectId, ownerId);
      if (input.parentId) {
        await this.lockHierarchy(tx.client, projectId);
        await this.validateParent(tx.client, projectId, input.parentId);
      }
      await requireLiveMutationToken(tx.client, actor, projectId);
      const {rows: [goal]} = await tx.client.query<Goal>(`
        INSERT INTO project_goals(project_id,name,description,parent_id,owner_id,target_date)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING ${goalFields}`,
      [projectId, input.name, input.description, input.parentId, ownerId, input.targetDate ?? null]);
      tx.publish({type: 'goals.changed', payload: {projectId, actorId: actor.id, goalId: goal!.id, operation: 'created'}});
      return this.withOwnerName(goal!, tx.client);
    });
  }

  update(actor: Actor, projectId: string, id: string, input: GoalPatch) {
    return this.mutate(actor, projectId, 'goals.edit', async tx => {
      // Serialize changes to parent edges for one project so reciprocal edits cannot both pass cycle detection.
      if (input.parentId !== undefined || input.archived !== undefined) await this.lockHierarchy(tx.client, projectId);
      const current = await this.get(projectId, id, tx.client, true);
      const owner = current.ownerId === actor.id && await this.access.can(actor,'goals.publish',{projectId},tx.client,'write');
      if (!owner) await this.access.requireProject(actor,'goals.manage',projectId,tx.client);
      if (input.version !== current.version)
        throw new ApiError(409, 'GOAL_STALE', 'The goal changed while you were editing it');
      const next = {...current, ...input};
      if (next.parentId && next.parentId !== current.parentId)
        await this.validateParent(tx.client, projectId, next.parentId, id);
      if (next.ownerId !== current.ownerId) await this.validateOwner(tx.client, projectId, next.ownerId);
      await requireLiveMutationToken(tx.client, actor, projectId);
      const {rows: [goal]} = await tx.client.query<Goal>(`
        UPDATE project_goals SET name=$3,description=$4,parent_id=$5,owner_id=$6,target_date=$7,version=version+1,
          archived_at=CASE WHEN $8::boolean THEN coalesce(archived_at,clock_timestamp())
            WHEN $8 IS FALSE THEN NULL ELSE archived_at END
        WHERE project_id=$1 AND id=$2 RETURNING ${goalFields}`,
      [projectId, id, next.name, next.description, next.parentId, next.ownerId, next.targetDate, input.archived ?? null]);
      await this.recordGoalChanges(tx.client, actor.id, current, goal!);
      tx.publish({type: 'goals.changed', payload: {projectId, actorId: actor.id, goalId: id, operation: 'updated'}});
      return this.withOwnerName(goal!, tx.client);
    });
  }

  async updates(projectId: string, goalId: string | null, page: PageInput): Promise<Page<GoalUpdate>> {
    if (goalId) await this.get(projectId, goalId);
    const result = await this.statusPage(client => queryPage<UpdateRow>(this.db, {
      sql: `SELECT ${updateFields} FROM goal_status_updates WHERE project_id=$1
        AND goal_id ${goalId ? '= $2' : 'IS NULL'}`, values: goalId ? [projectId, goalId] : [projectId],
    }, page, newest, client));
    return {...result, items: await this.formatUpdates(result.items)};
  }

  async readUpdate(projectId: string, goalId: string | null, id: string) {
    const {rows:[update]} = await this.db.pool.query<UpdateRow>(`SELECT ${updateFields} FROM goal_status_updates
      WHERE id=$1 AND project_id=$2 AND goal_id IS NOT DISTINCT FROM $3::uuid`, [id,projectId,goalId]);
    if (!update) throw resourceNotFound();
    return (await this.formatUpdates([update]))[0]!;
  }

  private async formatUpdates<T extends UpdateRow>(rows: T[], client?: IssueConnection) {
    const names = await this.withNames(rows, row => row.authorId, client);
    return rows.map(row => ({...row, authorName: names.get(row.authorId), createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt?.toISOString() ?? null}));
  }

  publish(actor: Actor, projectId: string, goalId: string | null, input: GoalUpdateInput) {
    return this.mutate(actor, projectId, 'goals.publish', async tx => {
      const goal = goalId ? await this.get(projectId, goalId, tx.client, true) : null;
      if (goal) {
        if (goal.archivedAt) throw goalArchived();
        if (goal.ownerId !== actor.id) await this.access.requireProject(actor, 'goals.manage', projectId, tx.client);
      }
      await requireLiveMutationToken(tx.client, actor, projectId);
      const {status,score} = await this.statusValues(tx.client,goal,input);
      if (goal && (goal.status !== status || goal.score !== score)) {
        await tx.client.query('UPDATE project_goals SET status=$2,score=$3,version=version+1 WHERE id=$1', [goal.id, status, score]);
        await this.recordGoalChanges(tx.client, actor.id, goal, {...goal, status, score});
      }
      const {rows: [update]} = await tx.client.query<UpdateRow>(`
        INSERT INTO goal_status_updates(project_id,goal_id,author_id,status,score,body)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING ${updateFields}`,
      [projectId, goalId, actor.id, status, score, input.body]);
      tx.publish({type: 'goals.status.published', payload: {
        projectId, actorId: actor.id, goalId: goalId ?? undefined, updateId: update!.id,
      }});
      return (await this.formatUpdates([update!], tx.client))[0]!;
    });
  }

  editUpdate(actor: Actor, projectId: string, goalId: string | null, updateId: string, input: GoalUpdatePatch) {
    return this.mutate(actor, projectId, 'goals.publish', async tx => {
      const {client} = tx;
      const {goal,current} = await this.lockedUpdate(client, actor, projectId, goalId, updateId, input.version);
      await requireLiveMutationToken(client, actor, projectId);
      const {status,score} = await this.statusValues(client,goal,input,current.score);
      const {rows: [update]} = await client.query<UpdateRow>(`
        UPDATE goal_status_updates SET status=$2,score=$3,body=$4,version=version+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${updateFields}`, [updateId, status, score, input.body]);
      if (goal) await this.syncGoalStatus(client, actor.id, goal);
      tx.publish({type: 'goals.status.updated', payload: {projectId, actorId: actor.id, goalId: goalId ?? undefined, updateId}});
      return (await this.formatUpdates([update!], client))[0]!;
    });
  }

  deleteUpdate(actor: Actor, projectId: string, goalId: string | null, updateId: string, version: number) {
    return this.mutate(actor, projectId, 'goals.publish', async tx => {
      const {client} = tx;
      const {goal} = await this.lockedUpdate(client, actor, projectId, goalId, updateId, version);
      await requireLiveMutationToken(client, actor, projectId);
      const timeZone = await readSiteSetting(client, 'timeZone');
      const result = await client.query(`DELETE FROM goal_status_updates WHERE id=$1
        AND date_trunc('week',created_at AT TIME ZONE $2::text)
          = date_trunc('week',statement_timestamp() AT TIME ZONE $2::text)`, [updateId, timeZone]);
      if (!result.rowCount)
        throw new ApiError(409, 'GOAL_UPDATE_DELETE_WINDOW', 'Only status updates from the current week can be deleted');
      if (goal) await this.syncGoalStatus(client, actor.id, goal);
      tx.publish({type: 'goals.status.deleted', payload: {projectId, actorId: actor.id, goalId: goalId ?? undefined, updateId}});
      return {id: updateId};
    });
  }

  private async lockedUpdate(client: IssueConnection, actor: Actor, projectId: string, goalId: string | null, updateId: string, version: number) {
    const goal = goalId ? await this.get(projectId, goalId, client, true) : null;
    if (goal?.archivedAt) throw goalArchived();
    const {rows: [current]} = await client.query<{author_id: string; version: number; score: number | null}>(
      `SELECT author_id,version,score::float8 FROM goal_status_updates
       WHERE id=$1 AND project_id=$2 AND goal_id IS NOT DISTINCT FROM $3::uuid FOR NO KEY UPDATE`,
      [updateId, projectId, goalId],
    );
    if (!current) throw resourceNotFound();
    if ((goal ? goal.ownerId : current.author_id) !== actor.id)
      await this.access.requireProject(actor, 'goals.manage', projectId, client);
    if (current.version !== version)
      throw new ApiError(409, 'GOAL_UPDATE_STALE', 'This status update changed while you were editing it');
    return {goal,current};
  }

  private async syncGoalStatus(client: IssueConnection, actorId: string, goal: Goal) {
    const {rows: [latest]} = await client.query<Pick<Goal, 'status' | 'score'>>(`
      SELECT status,score::float8 FROM goal_status_updates WHERE project_id=$1 AND goal_id=$2
      ORDER BY created_at DESC,id DESC LIMIT 1`, [goal.projectId, goal.id]);
    const status = latest?.status ?? 'pending';
    const score = latest?.score ?? null;
    if (goal.status === status && goal.score === score) return;
    await client.query('UPDATE project_goals SET status=$2,score=$3,version=version+1 WHERE id=$1', [goal.id, status, score]);
    await this.recordGoalChanges(client, actorId, goal, {...goal, status, score});
  }

  private followerTarget(projectId: string, goalId: string | null) {
    return goalId ? {table: 'goal_followers', field: 'goal_id', id: goalId}
      : {table: 'goal_project_followers', field: 'project_id', id: projectId};
  }

  async following(actor: Actor, projectId: string, goalId: string | null) {
    if (goalId) await this.get(projectId, goalId);
    const {table, field, id} = this.followerTarget(projectId, goalId);
    const {rowCount} = await this.db.pool.query(`SELECT 1 FROM ${table} WHERE ${field}=$1 AND user_id=$2 AND following`, [id, actor.id]);
    return {following: rowCount === 1};
  }

  follow(actor: Actor, projectId: string, goalId: string | null, following: boolean) {
    return this.mutate(actor, projectId, 'goals.follow', async tx => {
      if (goalId) await this.get(projectId, goalId, tx.client);
      await requireLiveMutationToken(tx.client, actor, projectId);
      const {table, field, id} = this.followerTarget(projectId, goalId);
      await tx.client.query(`INSERT INTO ${table}(${field},user_id,following) VALUES($1,$2,$3)
        ON CONFLICT (${field},user_id) DO UPDATE SET following=excluded.following`, [id, actor.id, following]);
      return {following};
    });
  }
}
