import {Inject, Injectable} from '@nestjs/common';
import type {Actor, GoalUpdate, HomeProject, HomeProjectCreate, HomeProjectPatch, HomeProjectUpdate} from '@taskcup/shared';
import {AccessService, ApiError, Database, resourceNotFound, type Transaction} from '../../core';
import {siteDirectoryFilter} from '../../core/guest-access';
import {byName, queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {readSiteSetting} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import type {IssueConnection} from '../issues';
import {admitsHomeProjects, homeProjectVisibility} from './home-project-access';
import {readableGoalProjects} from './issue-links';

type Page = {limit: number; cursor?: string; q?: string};
type Summary = Omit<HomeProject, 'description' | 'version' | 'projects' | 'goals' | 'access' | 'ownerName' | 'canEdit'>;
type ProjectRow = Summary & Pick<HomeProject, 'description' | 'version' | 'ownerName' | 'canEdit'>;
type UpdateRow = Omit<GoalUpdate, 'createdAt' | 'updatedAt'> & {createdAt: Date; updatedAt: Date | null};
const visibility = homeProjectVisibility('p','$1','$2');
const summary = `p.id,p.name,p.owner_id AS "ownerId",p.status,p.restricted,p.archived_at IS NOT NULL AS archived,
  coalesce(f.following,false) AS following`;
const updates = `u.id,u.home_project_id AS "projectId",NULL::uuid AS "goalId",u.author_id AS "authorId",u.status,u.body,
  u.version,u.created_at AS "createdAt",u.updated_at AS "updatedAt"`;
const newest = {keys: [{column: 'createdAt', direction: 'desc'}], id: {column: 'id', direction: 'desc'}} as const;
const stale = () => new ApiError(409, 'GOAL_STALE', 'This project changed while you were editing it');

@Injectable()
export class HomeProjects {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async list(actor: Actor, page: Page) {
    if (!admitsHomeProjects(actor)) return {items: [], nextCursor: null};
    const values = [actor.id, actor.sysadmin, ...(page.q ? [page.q] : [])];
    return queryPage<Summary>(this.db, {values, sql: `SELECT ${summary} FROM goal_home_projects p
      LEFT JOIN goal_home_project_followers f ON f.home_project_id=p.id AND f.user_id=$1
      WHERE ${visibility} ${page.q ? 'AND strpos(lower(p.name),lower($3))>0' : ''}`}, page, byName);
  }

  projectOptions(actor: Actor, page: Page) {
    if (!admitsHomeProjects(actor)) return {items: [], nextCursor: null};
    const scope = this.access.accessibleProjects(actor, 'project.view', 'read');
    const values = [...scope.values];
    const search = page.q ? 'WHERE strpos(lower(p.name),lower($' + values.push(page.q) + '))>0' : '';
    return queryPage<HomeProject['projects'][number]>(this.db, {values,sql: `
      SELECT p.id,p.name,p.key FROM (${scope.sql}) allowed JOIN projects p ON p.id=allowed.id ${search}`,
    }, page, byName);
  }

  private async project(actor: Actor, id: string, client: IssueConnection, lock = false) {
    if (!admitsHomeProjects(actor)) throw resourceNotFound();
    const {rows: [project]} = await client.query<ProjectRow>(`
      SELECT ${summary},p.description,p.version,owner.name AS "ownerName",
        ($2::boolean OR p.owner_id=$1 OR EXISTS (
          SELECT FROM goal_home_project_access a WHERE a.home_project_id=p.id AND a.user_id=$1 AND a.level='edit'
        )) AS "canEdit"
      FROM goal_home_projects p JOIN users owner ON owner.id=p.owner_id
      LEFT JOIN goal_home_project_followers f ON f.home_project_id=p.id AND f.user_id=$1
      WHERE p.id=$3 AND ${visibility}${lock ? ' FOR NO KEY UPDATE OF p' : ''}`, [actor.id, actor.sysadmin, id]);
    if (!project) throw resourceNotFound();
    return project;
  }

  async get(actor: Actor, id: string, client: IssueConnection = this.db.pool): Promise<HomeProject> {
    const project = await this.project(actor, id, client);
    const projectScope = this.access.accessibleProjects(actor, 'project.view', 'read');
    const goalScope = readableGoalProjects(this.access, actor);
    const readLinks = async <T extends {id: string}>(scope: {sql: string; values: readonly unknown[]}, select: string) =>
      (await client.query<T>(`WITH allowed AS MATERIALIZED (SELECT id FROM (${scope.sql}) scope)
        ${select} WHERE l.home_project_id=$${scope.values.length + 1} ORDER BY name,id`, [...scope.values,id])).rows;
    const projects = await readLinks<HomeProject['projects'][number]>(projectScope,
      'SELECT p.id,p.name,p.key FROM goal_home_project_links l JOIN allowed a ON a.id=l.project_id JOIN projects p ON p.id=a.id');
    const goals = await readLinks<HomeProject['goals'][number]>(goalScope,
      `SELECT g.id,g.name,g.project_id AS "projectId" FROM goal_home_project_goals l
       JOIN project_goals g ON g.id=l.goal_id JOIN allowed a ON a.id=g.project_id`);
    const access = project.canEdit ? (await client.query<NonNullable<HomeProject['access']>[number]>(`
      SELECT a.user_id AS "userId",a.level,u.name FROM goal_home_project_access a JOIN users u ON u.id=a.user_id
      WHERE a.home_project_id=$1 ORDER BY u.name,u.id`, [id])).rows : undefined;
    return {...project, projects, goals, access};
  }

  private write<T>(actor: Actor, run: (tx: Transaction) => Promise<T>) {
    if (!admitsHomeProjects(actor)) throw resourceNotFound();
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client, 'shared');
      if (!(await tx.client.query(`SELECT 1 WHERE ${siteDirectoryFilter('$1')}`, [actor.id])).rowCount)
        throw resourceNotFound();
      await requireLiveMutationToken(tx.client, actor);
      return run(tx);
    });
  }

  private async validatePeople(client: IssueConnection, ids: string[]) {
    if (!ids.length) return;
    const {rowCount} = await client.query(`SELECT u.id FROM users u
      WHERE u.id=ANY($1::uuid[]) AND ${admittedAccount('u')} AND NOT u.service_account`, [ids]);
    if (rowCount !== new Set(ids).size) throw resourceNotFound();
  }

  private async replaceLinks(actor: Actor, client: IssueConnection, id: string, input: Pick<HomeProjectPatch,'projectIds' | 'goalIds' | 'access'>) {
    if (input.projectIds || input.goalIds) {
      const current = await this.get(actor, id, client);
      for (const {next, previous, table, column} of [
        {next: input.projectIds, previous: current.projects, table: 'goal_home_project_links', column: 'project_id'},
        {next: input.goalIds, previous: current.goals, table: 'goal_home_project_goals', column: 'goal_id'},
      ]) {
        if (!next) continue;
        const keep = new Set(next);
        const before = new Set(previous.map(item => item.id));
        const removed = previous.filter(item => !keep.has(item.id)).map(item => item.id);
        const added = next.filter(id => !before.has(id));
        if (column === 'project_id') {
          for (const projectId of added)
            if (!await this.access.can(actor, 'project.view', {projectId}, client, 'read')) throw resourceNotFound();
        } else if (added.length) {
          const scope = readableGoalProjects(this.access, actor);
          const {rowCount} = await client.query(`SELECT g.id FROM project_goals g JOIN (${scope.sql}) a ON a.id=g.project_id
            WHERE g.id=ANY($${scope.values.length + 1}::uuid[]) AND g.archived_at IS NULL`, [...scope.values,added]);
          if (rowCount !== added.length) throw resourceNotFound();
        }
        if (removed.length) await client.query(`DELETE FROM ${table} WHERE home_project_id=$1 AND ${column}=ANY($2::uuid[])`, [id, removed]);
        if (added.length) await client.query(`INSERT INTO ${table}(home_project_id,${column}) SELECT $1,id
          FROM unnest($2::uuid[]) items(id) ON CONFLICT DO NOTHING`, [id, added]);
      }
    }
    if (input.access) {
      const users = input.access.map(grant => grant.userId);
      const levels = input.access.map(grant => grant.level);
      await this.validatePeople(client, users);
      await client.query('DELETE FROM goal_home_project_access WHERE home_project_id=$1 AND NOT (user_id=ANY($2::uuid[]))', [id, users]);
      if (users.length) await client.query(`INSERT INTO goal_home_project_access(home_project_id,user_id,level)
        SELECT $1,id,level FROM unnest($2::uuid[],$3::text[]) AS grant_row(id,level)
        ON CONFLICT (home_project_id,user_id) DO UPDATE SET level=excluded.level`, [id, users, levels]);
    }
  }

  create(actor: Actor, input: HomeProjectCreate) {
    return this.write(actor, async tx => {
      const {client} = tx;
      const owner = input.ownerId ?? actor.id;
      await this.validatePeople(client, [owner]);
      // Start with the creator as owner so link checks run with the creator's
      // audience even when ownership is assigned to someone else at creation.
      const {rows: [row]} = await client.query<{id: string}>(`INSERT INTO goal_home_projects(name,description,owner_id,restricted)
        VALUES($1,$2,$3,$4) RETURNING id`, [input.name,input.description,actor.id,input.restricted]);
      const id = row!.id;
      await this.replaceLinks(actor,client,id,input);
      if (owner !== actor.id) {
        await client.query('UPDATE goal_home_projects SET owner_id=$2 WHERE id=$1', [id,owner]);
        // Keep the original creator able to manage and access a restricted project.
        await client.query(`INSERT INTO goal_home_project_access(home_project_id,user_id,level) VALUES($1,$2,'edit')
          ON CONFLICT (home_project_id,user_id) DO UPDATE SET level='edit'`, [id,actor.id]);
      }
      await this.followOwner(client,id,owner);
      tx.publish({type:'goals.home.project.changed',payload:{homeProjectId:id,actorId:actor.id,operation:'created'}});
      return this.get(actor,id,client);
    });
  }

  patch(actor: Actor, id: string, input: HomeProjectPatch) {
    return this.write(actor, async tx => {
      const {client} = tx;
      const current = await this.project(actor,id,client,true);
      if (!current.canEdit) throw new ApiError(403, 'FORBIDDEN', 'Edit access is required');
      if (input.version !== current.version) throw stale();
      const next = {...current, ...input};
      if (next.ownerId !== current.ownerId) await this.validatePeople(client, [next.ownerId]);
      await this.replaceLinks(actor,client,id,input);
      await client.query(`UPDATE goal_home_projects SET name=$2,description=$3,owner_id=$4,restricted=$5,
        archived_at=CASE WHEN $6 THEN coalesce(archived_at,clock_timestamp()) ELSE NULL END,version=version+1 WHERE id=$1`,
      [id,next.name,next.description,next.ownerId,next.restricted,next.archived]);
      if (next.ownerId !== current.ownerId) await this.followOwner(client,id,next.ownerId);
      tx.publish({type:'goals.home.project.changed',payload:{homeProjectId:id,actorId:actor.id,operation:'updated'}});
      // A user can transfer ownership or remove their own sharing grant.
      // The PATCH response reports access as it stands after the change.
      if (next.restricted && !actor.sysadmin && next.ownerId !== actor.id &&
        !(await client.query('SELECT FROM goal_home_project_access WHERE home_project_id=$1 AND user_id=$2', [id, actor.id])).rowCount)
        return {id, accessRemoved: true as const};
      return this.get(actor,id,client);
    });
  }

  private followOwner(client: IssueConnection, id: string, owner: string) {
    return client.query('INSERT INTO goal_home_project_followers(home_project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [id,owner]);
  }

  async following(actor: Actor, id: string) {
    return {following: (await this.project(actor,id,this.db.pool)).following};
  }

  follow(actor: Actor, id: string, following: boolean) {
    return this.write(actor, async ({client}) => {
      await this.project(actor,id,client,true);
      await client.query(`INSERT INTO goal_home_project_followers(home_project_id,user_id,following) VALUES($1,$2,$3)
        ON CONFLICT (home_project_id,user_id) DO UPDATE SET following=excluded.following`, [id,actor.id,following]);
      return {following};
    });
  }

  private presentUpdate(row: UpdateRow, authorName?: string) {
    return {...row, authorName, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt?.toISOString() ?? null};
  }

  async updates(actor: Actor, id: string, page: Page) {
    return this.db.transaction(async ({client}) => {
      await this.project(actor,id,client);
      await client.query('SET LOCAL enable_sort=off');
      const result = await queryPage<UpdateRow & {authorName?: string}>(this.db, {values:[id],
        sql: `SELECT ${updates},(SELECT name FROM users WHERE id=u.author_id) AS "authorName"
          FROM goal_home_project_updates u WHERE u.home_project_id=$1`,
      }, page, newest, client);
      return {...result, items: result.items.map(row => this.presentUpdate(row,row.authorName))};
    });
  }

  async readUpdate(actor: Actor, id: string, updateId: string) {
    await this.project(actor,id,this.db.pool);
    const {rows:[update]} = await this.db.pool.query<UpdateRow & {authorName?: string}>(`
      SELECT ${updates},(SELECT name FROM users WHERE id=u.author_id) AS "authorName"
      FROM goal_home_project_updates u WHERE u.home_project_id=$1 AND u.id=$2`, [id,updateId]);
    if (!update) throw resourceNotFound();
    return this.presentUpdate(update,update.authorName);
  }

  changeUpdate(actor: Actor, id: string, action: {kind:'publish'; input: HomeProjectUpdate} |
    {kind:'edit'; updateId: string; input: HomeProjectUpdate & {version: number}} |
    {kind:'delete'; updateId: string; version: number}) {
    return this.write(actor, async tx => {
      const {client} = tx;
      const project = await this.project(actor,id,client,true);
      if (!project.canEdit) throw new ApiError(403, 'FORBIDDEN', 'Edit access is required');
      if (project.archived) throw new ApiError(409, 'GOAL_ARCHIVED', 'Restore the project before changing its updates');
      const reference = {homeProjectId:id, actorId:actor.id};
      if (action.kind === 'publish') {
        const {rows:[row]} = await client.query<UpdateRow>(`INSERT INTO goal_home_project_updates AS u(home_project_id,author_id,status,body)
          VALUES($1,$2,$3,$4) RETURNING ${updates}`, [id,actor.id,action.input.status,action.input.body]);
        await this.syncStatus(client,project);
        tx.publish({type:'goals.home.status.published',payload:{...reference,updateId:row!.id}});
        return this.presentUpdate(row!);
      }
      const {updateId} = action;
      const {rows:[current]} = await client.query<{version: number}>(`SELECT version FROM goal_home_project_updates
        WHERE id=$1 AND home_project_id=$2 FOR NO KEY UPDATE`, [updateId,id]);
      if (!current) throw resourceNotFound();
      if (current.version !== (action.kind === 'edit' ? action.input.version : action.version)) throw stale();
      if (action.kind === 'edit') {
        const {rows:[row]} = await client.query<UpdateRow>(`UPDATE goal_home_project_updates u SET
          status=$2,body=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING ${updates}`,
        [updateId,action.input.status,action.input.body]);
        await this.syncStatus(client,project);
        tx.publish({type:'goals.home.status.updated',payload:{...reference,updateId}});
        return this.presentUpdate(row!);
      }
      const timeZone = await readSiteSetting(client,'timeZone');
      const deleted = await client.query(`DELETE FROM goal_home_project_updates WHERE id=$1
        AND date_trunc('week',created_at AT TIME ZONE $2::text)=date_trunc('week',statement_timestamp() AT TIME ZONE $2::text)`,
      [updateId,timeZone]);
      if (!deleted.rowCount) throw new ApiError(409,'GOAL_UPDATE_DELETE_WINDOW','Only updates from the current week can be deleted');
      await this.syncStatus(client,project);
      tx.publish({type:'goals.home.status.deleted',payload:{...reference,updateId}});
      return {id:updateId};
    });
  }

  private async syncStatus(client: IssueConnection, project: ProjectRow) {
    const {rows: [latest]} = await client.query<{status: HomeProject['status']}>(`SELECT status FROM goal_home_project_updates
      WHERE home_project_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [project.id]);
    const status = latest?.status ?? 'pending';
    if (status !== project.status) await client.query(
      'UPDATE goal_home_projects SET status=$2,version=version+1 WHERE id=$1', [project.id,status],
    );
  }
}
