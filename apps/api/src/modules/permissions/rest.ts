import {Get, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {taskcupPipeline, taskcupRecord,actionRules, actions, idSchema, issueKeySchema, projectKeySchema, type Action, type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, ReadOnly, Require, parse, type ActorRequest} from '../../core';
import {ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {emptyRestQuery, restNotFound, restPage, restPageInput, restPageQuery, restPageSchema, RestV3} from '../../core/rest-api';
import {restEntityRef,restExternalIds,restId,resolveRestIds} from '../../core/rest-ids';
import {admittedAccount} from '../../core/selectable-people';
import {byName, queryPage} from '../../core/pagination';

const keys = {
  ADMINISTER:'permissions.admin',
  ADMINISTER_PROJECTS:'permissions.manage',
  ASSIGNABLE_USER:'issue.assignable',
  ASSIGN_ISSUES:'issue.assign',
  BROWSE_PROJECTS:'project.view',
  CREATE_ISSUES:'issue.create',
  DELETE_ISSUES:'issue.delete',
  EDIT_ISSUES:'issue.edit',
  TRANSITION_ISSUES:'issue.transition',
  ADD_COMMENTS:'issue.comment',
  SET_ISSUE_SECURITY:'permissions.security',
  VIEW_VOTERS_AND_WATCHERS:'issue-extras.watchers.view',
  MANAGE_WATCHERS:'issue-extras.watchers.manage',
  WORK_ON_ISSUES:'worklog.add',
} as const satisfies Record<string,Action>;

function permissionAction(key: string): Action | undefined {
  if (Object.hasOwn(keys,key)) return keys[key as keyof typeof keys];
  if (Object.hasOwn(actionRules,key)) return key as Action;
}

const keySchema = z.string().min(1).max(100).refine(key => permissionAction(key) !== undefined,
  {message:'Unknown permission key'});
function keysFor(scope: 'global' | 'project') {
  return keySchema.refine(key => actionRules[permissionAction(key)!].scope === scope,
    {message:'Permission has a different scope'}).array().max(50);
}

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const myQuery = z.object({
  permissions:taskcupPipeline(taskcupPipeline(z.string().max(5050).transform(value=>value.split(','))).pipe(keySchema.array().min(1).max(50))),
  projectKey:taskcupPipeline(z.string().toUpperCase().pipe(projectKeySchema)).optional(), projectId:restEntityRef.optional(),
  issueKey:issueKeySchema.optional(), issueId:restEntityRef.optional(),
}).strict();
const permission = z.object({id:z.string(),key:z.string(),name:z.string(),description:z.string(),
  type:z.enum(['GLOBAL','PROJECT']),havePermission:z.boolean().optional()}).strict();
const myResult = z.object({permissions:taskcupRecord(z.string(),permission)}).strict();
const ids = restEntityRef.nullable().array().max(1000).default([]);
const batchGroup = z.object({
  permissions:keysFor('project'), projects:ids, issues:ids,
}).strict();
const batchBody = z.object({
  accountId:id.optional(),
  globalPermissions:keysFor('global').default([]),
  projectPermissions:batchGroup.nullable().array().max(50).default([]),
}).strict();
const batchResult = z.object({
  globalPermissions:z.string().array(),
  projectPermissions:z.array(z.object({permission:z.string(),projects:restEntityRef.array(),issues:restEntityRef.array()}).strict()),
}).strict();
const projectKeys = z.object({permissions:keysFor('project').min(1)}).strict();
const project = z.object({id:restId,key:projectKeySchema,name:z.string()}).strict();
const unique = <T>(values: readonly T[]) => [...new Set(values)];
const permissionInfo = (key: string) => ({
  id:key,key,name:key,description:'Taskcup permission ' + permissionAction(key),
  type:actionRules[permissionAction(key)!].scope === 'global' ? 'GLOBAL' as const : 'PROJECT' as const,
});

@RestV3('mypermissions')
export class RestMyPermissions {
  constructor(@Inject(AccessService) private readonly access: AccessService, @Inject(Database) private readonly db: Database) {}

  private async visibleProjectGrants(actor: Actor, requested: Action[]) {
    if (requested.length === 0) return new Set<Action>();
    const visible = this.access.accessibleProjects(actor);
    const {rows} = await this.db.pool.query<{action:Action}>(
      `SELECT DISTINCT allowed.action FROM (${visible.sql}) project
       CROSS JOIN unnest(project.actions) allowed(action) WHERE allowed.action=ANY($4::text[])`,
      [...visible.values,requested],
    );
    return new Set(rows.map(row=>row.action));
  }

  @Get()
  @Require('account.self')
  @ApiResponse(myResult)
  async get(@Req() {actor}: ActorRequest, @ApiQuery(myQuery) input: unknown) {
    const {permissions,projectId,projectKey,issueId,issueKey} = parse(myQuery,input);
    if ((projectId && projectKey) || (issueId && issueKey))
      throw new ApiError(400,'INVALID_INPUT','Specify one identifier for each context');
    const projectRef = projectId ?? projectKey;
    const issueRef = issueId ?? issueKey;
    const scope = issueRef ? await this.access.resolveScope('issueIdOrKey',issueRef) : undefined;
    if (scope && !await this.access.can(actor,'issue.view',scope,undefined,'read')) throw restNotFound();
    const requested = projectRef ? await this.access.resolveScope('projectIdOrKey',projectRef) : undefined;
    if (requested && (!await this.access.can(actor,'project.view',requested,undefined,'read') ||
        (scope && requested.projectId !== scope.projectId))) throw restNotFound();
    const context = scope ?? requested;
    const projectActions = unique(permissions.map(key=>permissionAction(key)!)).filter(action=>actionRules[action].scope === 'project');
    const visibleGrants = context ? undefined : await this.visibleProjectGrants(actor,projectActions);
    const entries = await Promise.all(unique(permissions).map(async key => {
      const action = permissionAction(key)!;
      const havePermission = visibleGrants && actionRules[action].scope === 'project'
        ? visibleGrants.has(action) : await this.access.can(actor,action,context);
      return [key,{...permissionInfo(key),havePermission}] as const;
    }));
    return {permissions:Object.fromEntries(entries)};
  }
}

@RestV3('permissions')
export class RestPermissions {
  constructor(@Inject(AccessService) private readonly access: AccessService, @Inject(Database) private readonly db: Database) {}

  private async subject(actor: Actor, accountId?: string): Promise<Actor> {
    if (!accountId || accountId === actor.id) return actor;
    if (!await this.access.can(actor,'permissions.admin')) throw new ApiError(403,'FORBIDDEN','Permission denied');
    await this.access.verifyAdminAction(actor,'permissions.admin');
    const {rows:[person]} = await this.db.pool.query<Pick<Actor,'sysadmin'|'directoryActions'|'guest'>>(
      `SELECT sysadmin,directory_actions(u) AS "directoryActions",
        EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
        FROM users u WHERE u.id=$1 AND ${admittedAccount('u')}`,[accountId],
    );
    if (!person) throw restNotFound();
    return {...person,id:accountId,sessionId:''};
  }

  @Get()
  @Require('account.self')
  @ApiResponse(myResult)
  catalogue(@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return {permissions:Object.fromEntries([...Object.keys(keys),...actions].map(key=>[key,permissionInfo(key)]))};
  }

  @Post('check')
  @HttpCode(200)
  @ReadOnly()
  @Require('account.self')
  @ApiResponse(batchResult)
  async check(@Req() {actor}: ActorRequest, @ApiQuery(emptyRestQuery) query: unknown, @ApiBody(batchBody) body: unknown) {
    parse(emptyRestQuery,query);
    const {accountId, globalPermissions, projectPermissions} = parse(batchBody,body);
    const groups = projectPermissions.filter(group=>group !== null);
    const projects = unique(groups.flatMap(group=>group.projects).filter(value=>value !== null));
    const issues = unique(groups.flatMap(group=>group.issues).filter(value=>value !== null));
    if (projects.length > 1000 || issues.length > 1000)
      throw new ApiError(400,'INVALID_INPUT','Check up to 1000 projects and 1000 issues per request');
    const subject = await this.subject(actor,accountId);
    const [projectIds,issueIds] = await Promise.all([
      resolveRestIds(this.db.pool,'projects',projects),
      resolveRestIds(this.db.pool,'issues',issues),
    ]);
    const projectLookup = new Map(projects.map((reference,index)=>[reference,projectIds[index]]));
    const issueLookup = new Map(issues.map((reference,index)=>[reference,issueIds[index]]));
    const knownProjects = projectIds.filter((id):id is string=>id!==null);
    const knownIssues = issueIds.filter((id):id is string=>id!==null);
    const [ownProjects, ownIssues] = await Promise.all([
      knownProjects.length ? this.access.projectActions(actor,knownProjects) : new Map<string,Action[]>(),
      this.access.issueActionMatrix(actor,knownIssues),
    ]);
    const [projectActions, issueActions] = subject === actor ? [ownProjects,ownIssues] : await Promise.all([
      this.access.projectActions(subject,[...ownProjects.keys()]),
      this.access.issueActionMatrix(subject,[...ownIssues.keys()]),
    ]);
    const global = await Promise.all(unique(globalPermissions).map(async key =>
      await this.access.can(subject,permissionAction(key)!) ? key : null));
    const grants = new Map<string,{permission:string;projects:Set<string>;issues:Set<string>}>();
    for (const group of groups) for (const key of group.permissions) {
      const action = permissionAction(key)!;
      const grant = grants.get(key) ?? {permission:key,projects:new Set<string>(),issues:new Set<string>()};
      for (const reference of group.projects) {
        const projectId = reference && projectLookup.get(reference);
        if (projectId && projectActions.get(projectId)?.includes(action)) grant.projects.add(reference);
      }
      for (const reference of group.issues) {
        const issueId = reference && issueLookup.get(reference);
        if (issueId && issueActions.get(issueId)?.includes(action)) grant.issues.add(reference);
      }
      grants.set(key,grant);
    }
    return {
      globalPermissions:global.filter(key=>key !== null),
      projectPermissions:[...grants.values()].map(grant => ({permission:grant.permission,projects:[...grant.projects],issues:[...grant.issues]})),
    };
  }

  @Post('project')
  @HttpCode(200)
  @ReadOnly()
  @Require('account.self')
  @ApiResponse(restPageSchema(project))
  async permitted(@Req() {actor}: ActorRequest, @ApiQuery(restPageQuery) input: unknown, @ApiBody(projectKeys) body: unknown) {
    const page = parse(restPageQuery,input);
    const {permissions} = parse(projectKeys,body);
    const visible = this.access.accessibleProjects(actor);
    const result = await queryPage<z.infer<typeof project>>(this.db,{
      sql:`SELECT p.id,p.key,p.name FROM (${visible.sql}) a JOIN projects p USING(id) WHERE a.actions @> $4::text[]`,
      values:[...visible.values,permissions.map(key=>permissionAction(key)!)],
      cursorContext:'rest-permitted-projects:' + permissions.slice().sort().join(','),
    },restPageInput(page),byName);
    const ids = await restExternalIds(this.db.pool,'projects',result.items.map(({id})=>id));
    return restPage({...result,items:result.items.map(item=>({...item,id:ids.get(item.id)!}))},page.maxResults);
  }
}
