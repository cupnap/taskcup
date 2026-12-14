import {guestDirectoryFilter, projectDirectoryPeople, siteDirectoryFilter} from '../../core/guest-access';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import {
  addedMentionReferences, documentReferences, draftIssueMentionResolveSchema, draftIssueMentionSearchSchema, mentionKey, mentionRanges,
  issueMentionResolveSchema, issueMentionSearchSchema, type Actor, type IssueMention, type IssuePerson, type RichDocument,
} from '@taskcup/shared';
import { Inject, Injectable } from '@nestjs/common';
import { AccessService, ApiError, Database, parse } from '../../core';
import { byName, queryPage } from '../../core/pagination';
import { type IssueConnection } from './reader';

type IssueScope = {issueId: string; projectId: string};
type People = {sql: string; values: readonly unknown[]};
type MentionsContext = {actor: Actor; access: AccessService; client: IssueConnection};
type MentionSelection = {ids?: string[]; teamIds?: string[]};
type MentionSearch = {includeTeams?: boolean; q?: string; limit: number; cursor?: string};

function canListTeams({actor,access,client}: MentionsContext) {
  return access.can(actor,'teams.view',{},client,'read');
}

function mentionReferences(value: unknown) {
  if (typeof value === 'string') {
    const found = addedMentionReferences(value);
    return {people: found.flatMap(({id, kind}) => kind ? [] : [id]), teams: found.flatMap(({id, kind}) => kind === 'team' ? [id] : [])};
  }
  const doc = value as RichDocument | null;
  if (doc?.type !== 'doc' || !Array.isArray(doc.content)) return {people: [], teams: []};
  const {mentionIds, teamIds} = documentReferences(doc);
  return {people: mentionIds, teams: teamIds};
}

// Mentions added by an edit: Markdown tokens or rich document mention nodes.
export async function issueMentionEvent(
  text: unknown, previous: unknown, context: MentionsContext, documentMentionIds?: string[],
) {
  const current = mentionReferences(text);
  const before = mentionReferences(previous);
  const added = (ids: string[], old: string[]) => [...new Set(ids)].filter(id => !old.includes(id));
  const mentionIds = documentMentionIds ?? added(current.people, before.people);
  const mentionTeamIds = added(current.teams, before.teams);
  if (mentionTeamIds.length && await canListTeams(context)) {
    const {rows} = await context.client.query<{id:string}>(
      `SELECT id FROM teams WHERE id=ANY($1::uuid[]) AND archived_at IS NULL
       AND ${siteDirectoryFilter('$2')}`, [mentionTeamIds,context.actor.id]);
    const available = new Set(rows.map(({id}) => id));
    if (available.size) return {mentionIds,mentionTeamIds:mentionTeamIds.filter(id => available.has(id))};
  }
  return {mentionIds};
}

// Team queries read the actor from the last parameter.
function directoryPeople(people: People, actor: Actor, permittedProject?: string): People {
  const values: unknown[] = [...people.values];
  const projectRoster = permittedProject
    ? ` AND person.id IN (${projectDirectoryPeople('$' + values.push(permittedProject))})`
    : '';
  const user = '$' + values.push(actor.id);
  return {sql:`SELECT id,name FROM (${people.sql}) person WHERE ${guestDirectoryFilter(user, 'person.id')}${projectRoster}`, values};
}

const teamsWithReaders = (actor: string) => `
  SELECT t.id,t.name,t.description FROM teams t
  JOIN (SELECT DISTINCT m.team_id FROM team_members m JOIN eligible e ON e.id=m.user_id
        WHERE ${siteDirectoryFilter('e.id')}) readable ON readable.team_id=t.id
  WHERE t.archived_at IS NULL AND ${siteDirectoryFilter(actor)}`;

function orderedNames<T extends IssueMention>(ids: readonly string[], rows: T[]) {
  const byId = new Map(rows.map(row => [row.id,row]));
  return ids.flatMap(id => byId.get(id) ?? []);
}

async function mentionDirectoryProject(access: AccessService, query: IssueConnection, actor: Actor, projectId: string) {
  await access.requireProject(actor, 'project.members.view', projectId, query, undefined, 'read');
  return await access.can(actor, 'permission-directory.people.browse', {}, query, 'read') ? undefined : projectId;
}

// Team references stay Markdown tokens inside the text nodes of a document.
function teamReferences(document: RichDocument) {
  return documentReferences(document).teamIds;
}

async function teamMentionNames(context: MentionsContext, ids: readonly string[]) {
  const teams = [...new Set(ids)];
  if (!teams.length || !await canListTeams(context)) return new Map<string, IssueMention>();
  const {rows} = await context.client.query<IssueMention>(
    `SELECT id,name,'team' AS kind FROM teams WHERE id=ANY($1::uuid[]) AND archived_at IS NULL
      AND ${siteDirectoryFilter('$2')}`, [teams, context.actor.id]);
  return new Map(rows.map((team) => [mentionKey(team), team]));
}

export async function availableDraftMentions(access: AccessService, query: IssueConnection, actor: Actor,
  scope: Parameters<AccessService['draftIssuePeople']>[0], ids: string[],
) {
  if (!ids.length || actor.anonymous || !await access.can(actor, 'project.members.view', {projectId:scope.projectId}, query, 'read'))
    return new Set<string>();
  const project = await access.can(actor, 'permission-directory.people.browse', {}, query, 'read') ? undefined : scope.projectId;
  const people = directoryPeople(access.draftIssuePeople(scope), actor, project);
  const {rows} = await query.query<{id: string}>(
    `SELECT id FROM (${people.sql}) candidates WHERE id=ANY($${people.values.length + 1}::uuid[])`, [...people.values, ids]);
  return new Set(rows.map(({id}) => id));
}

export function redactUnavailableMentions(text: string, available: ReadonlySet<string>) {
  for (const {id, kind, start, end} of mentionRanges(text).reverse()) {
    if (!kind && !available.has(id)) text = text.slice(0,start) + '@…' + text.slice(end);
  }
  return text;
}

export async function requireMentionRecipients(access: AccessService, query: IssueConnection, actor: Actor, projectId: string, ids: string[]) {
  if (!ids.length) return;
  if (actor.anonymous) throw new ApiError(400, 'INVALID_INPUT', 'Sign in to mention an account');
  const restrictedProject = await mentionDirectoryProject(access, query, actor, projectId);
  if (!restrictedProject && !actor.guest) return;
  const missing = await query.query(`SELECT FROM unnest($1::uuid[]) recipient(id) WHERE NOT EXISTS (
    SELECT FROM users u WHERE u.id=recipient.id AND ${selectablePerson('u')}
      AND u.id IN (${projectDirectoryPeople('$3')}) AND ${guestDirectoryFilter('$2', 'u.id')}
  ) LIMIT 1`, [ids, actor.id, projectId]);
  if (missing.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Mention recipient not found');
}

export async function issueMentionRecipients(
  access: AccessService, query: IssueConnection, actor: Actor, scope: IssueScope, ids: string[],
): Promise<People> {
  await requireMentionRecipients(access, query, actor, scope.projectId, ids);
  const visitor = await access.authenticateVisitor(query);
  // A recipient of a public issue can follow its link without signing in, including after a guest reassignment.
  if (visitor && await access.can(visitor,'issue.view',scope,query,'read'))
    return {sql:`SELECT u.id,u.name FROM users u WHERE u.id=ANY($1::uuid[]) AND ${selectablePerson('u')}`,values:[ids]};
  return access.issuePeople(scope, query, ids);
}

export type MentionText = {issueId: string; projectId: string; commentId?: string; document: RichDocument};
export type MentionNames = (text: MentionText) => ReadonlyMap<string, IssueMention>;

type Mentioned = MentionText & {ids: readonly string[]};
type MentionRow = {kind: 'person' | 'unchecked' | 'allowed' | 'unverified'; issue_id: string | null; comment_id: string | null; id: string | null; name: string | null};

const textKey = (issueId: string, commentId?: string | null) => issueId + ':' + (commentId ?? '');
const renumber = (sql: string, offset: number) => sql.replace(/\$(\d+)/g, (_, n: string) => '$' + (Number(n) + offset));
const unique = <T>(values: readonly T[]) => [...new Set(values)];

// One query returns every mentioned person, the texts saved before mentions were checked,
// and per issue the mentioned people who may view it, which is the check for new mentions.
async function mentionQuery(
  query: IssueConnection, access: AccessService, actor: Actor, mentioned: readonly Mentioned[], includeArchived: boolean,
) {
  const values: unknown[] = [];
  const bind = (value: unknown) => '$' + values.push(value);
  const texts = `SELECT t.issue_id,t.comment_id,coalesce(c.unchecked_mentions,i.unchecked_mentions) AS unchecked
    FROM unnest(${bind(mentioned.map(({issueId}) => issueId))}::uuid[],${bind(mentioned.map(({commentId}) => commentId ?? null))}::uuid[]) t(issue_id,comment_id)
    JOIN issues i ON i.id=t.issue_id LEFT JOIN issue_comments c ON c.id=t.comment_id AND c.issue_id=t.issue_id`;
  const includesRecipient = (field: string) => `CASE jsonb_typeof(${field})
    WHEN 'object' THEN jsonb_path_exists(${field}, '$.** ? (@.type == "mention" && @.attrs.id == $id)',
      jsonb_build_object('id',recipient.id::text))
    WHEN 'string' THEN strpos(lower(${field} #>> '{}'),'@[' || recipient.id::text || ']')>0
    ELSE false END`;
  const parts = [
    `SELECT 'person' AS kind,NULL::uuid AS issue_id,NULL::uuid AS comment_id,u.id,u.name FROM users u
      WHERE u.id=ANY(${bind(unique(mentioned.flatMap(({ids}) => ids)))}::uuid[])
        AND ${registeredPerson('u')} AND ${guestDirectoryFilter(bind(actor.id), 'u.id')}`,
    `SELECT 'unchecked',issue_id,comment_id,NULL,NULL FROM texts WHERE unchecked`,
    `SELECT 'unverified',t.issue_id,t.comment_id,recipient.id,NULL FROM texts t
      JOIN issues i ON i.id=t.issue_id JOIN users author ON author.id=coalesce(i.creator_id,i.author_id) AND author.anonymous_author
      CROSS JOIN unnest(${bind(unique(mentioned.flatMap(({ids}) => ids)))}::uuid[]) recipient(id)
      WHERE t.comment_id IS NULL AND NOT EXISTS (
        SELECT FROM issue_history h JOIN users editor ON editor.id=h.actor_id
        WHERE h.field='description' AND h.issue_id=t.issue_id AND NOT editor.anonymous_author
          AND ${includesRecipient('h.new_value')} AND NOT ${includesRecipient('h.old_value')}
      )`,
  ];
  for (const scope of new Map(mentioned.map(({issueId, projectId}) => [issueId, {issueId, projectId}])).values()) {
    const ids = unique(mentioned.flatMap(text => text.issueId === scope.issueId ? text.ids : []));
    const people = await access.issuePeople(scope, query, ids, includeArchived);
    const sql = renumber(people.sql, values.length);
    values.push(...people.values);
    const issue = bind(scope.issueId) + '::uuid';
    parts.push(`SELECT 'allowed',${issue},NULL,p.id,NULL FROM (${sql}) p
      WHERE EXISTS (SELECT 1 FROM texts WHERE issue_id=${issue} AND unchecked)`);
  }
  return {sql: `WITH texts AS MATERIALIZED (${texts}) ${parts.join(' UNION ALL ')}`, values};
}

function mentionLookup(rows: readonly MentionRow[], teams: ReadonlyMap<string, IssueMention> = new Map()): MentionNames {
  const people = new Map(rows.flatMap((row) => row.kind === 'person' ? [[row.id!, {id: row.id!, name: row.name!}] as const] : []));
  const unchecked = new Set(rows.flatMap((row) => row.kind === 'unchecked' ? [textKey(row.issue_id!, row.comment_id)] : []));
  const allowed = new Map<string, Map<string, IssuePerson>>();
  for (const row of rows) {
    const person = row.kind === 'allowed' && people.get(row.id!);
    if (!person) continue;
    allowed.set(row.issue_id!, (allowed.get(row.issue_id!) ?? new Map()).set(person.id, person));
  }
  const unverified = new Map<string,Set<string>>();
  for (const row of rows) {
    if (row.kind !== 'unverified') continue;
    const key = textKey(row.issue_id!,row.comment_id);
    const ids = unverified.get(key) ?? new Set<string>();
    ids.add(row.id!);
    unverified.set(key,ids);
  }
  const none = new Map<string, IssuePerson>();
  return (text) => {
    const key = textKey(text.issueId, text.commentId);
    const visible = unchecked.has(key) ? allowed.get(text.issueId) ?? none : people;
    const hidden = unverified.get(key);
    const shown: Map<string, IssueMention> = new Map(hidden ? [...visible].filter(([id]) => !hidden.has(id)) : visible);
    for (const id of teamReferences(text.document)) {
      const team = teams.get(mentionKey({id, kind: 'team'}));
      if (team) shown.set(mentionKey(team), team);
    }
    return shown;
  };
}

// Only resolve names for mentions in issue content the caller may already read. Text saved
// before mentions were checked shows a name only for someone who may view that issue now.
export async function issueMentionNames(
  query: IssueConnection, access: AccessService, actor: Actor, texts: readonly MentionText[], includeArchived = false,
): Promise<MentionNames> {
  const teams = await teamMentionNames({actor, access, client: query}, texts.flatMap((text) => teamReferences(text.document)));
  const mentioned = texts.flatMap((text) => {
    const ids = documentReferences(text.document).mentionIds;
    return ids.length ? [{...text, ids}] : [];
  });
  if (!mentioned.length) return mentionLookup([], teams);
  const {sql, values} = await mentionQuery(query, access, actor, mentioned, includeArchived);
  return mentionLookup((await query.query<MentionRow>(sql, values)).rows, teams);
}

export function presentIssueMentions(text: MentionText, names: MentionNames) {
  const known = names(text);
  if (!known.size) return {};
  const mentions = [
    ...documentReferences(text.document).mentionIds.flatMap((id) => known.get(id) ?? []),
    ...teamReferences(text.document).flatMap((id) => known.get(mentionKey({id, kind: 'team'})) ?? []),
  ];
  return mentions.length ? {mentions} : {};
}

@Injectable()
export class IssueMentionPeople {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
  ) {}

  private async mentionDirectory(actor: Actor, projectId: string) {
    if (actor.anonymous) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
    return mentionDirectoryProject(this.access, this.db.pool, actor, projectId);
  }

  private async search(actor: Actor, people: People, {q,includeTeams,...page}: MentionSearch) {
    const pattern = q ? '%' + q.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_') + '%' : null;
    const term = '$' + (people.values.length + 1);
    if (!includeTeams || !await canListTeams({actor,client:this.db.pool,access:this.access})) {
      return queryPage<IssuePerson>(this.db, {
        sql: `SELECT id,name FROM (${people.sql}) candidates
          WHERE (${term}::text IS NULL OR name ILIKE ${term})`,
        values: [...people.values, pattern],
      }, page, byName);
    }
    const actorParam = '$' + people.values.length;
    const result = await queryPage<IssuePerson & {kind: 'team' | 'person'}>(this.db, {
      sql: `WITH eligible AS MATERIALIZED (${people.sql})
        SELECT id,name,'person'::text AS kind FROM eligible WHERE ${term}::text IS NULL OR name ILIKE ${term}
        UNION ALL
        SELECT id,name,'team' FROM (${teamsWithReaders(actorParam)}) teams
        WHERE ${term}::text IS NULL OR name ILIKE ${term} OR description ILIKE ${term}`,
      values: [...people.values,pattern],
    }, page, {keys:[{column:'name'},{column:'kind'}], id:{column:'id'}});
    return {...result,items:result.items.map(({kind,id,name}) => kind === 'team' ? {kind,id,name} : {id,name})};
  }

  private async resolve(actor: Actor, people: People, {ids = [],teamIds = []}: MentionSelection) {
    const client = this.db.pool;
    const items: IssueMention[] = [];
    const param = '$' + (people.values.length + 1);
    if (ids.length) {
      const {rows} = await client.query<IssuePerson>(
        `SELECT id,name FROM (${people.sql}) candidates WHERE id=ANY(${param}::uuid[])`, [...people.values,ids]);
      items.push(...orderedNames(ids,rows));
    }
    if (teamIds.length && await canListTeams({actor,client,access:this.access})) {
      const actorParam = '$' + people.values.length;
      const {rows} = await client.query<IssueMention>(
        `WITH eligible AS MATERIALIZED (${people.sql})
         SELECT id,name,'team' AS kind FROM (${teamsWithReaders(actorParam)}) teams WHERE id=ANY(${param}::uuid[])`,
        [...people.values,teamIds]);
      items.push(...orderedNames(teamIds,rows));
    }
    return {items};
  }

  async searchIssue(actor: Actor, scope: IssueScope, query: unknown) {
    const project = await this.mentionDirectory(actor, scope.projectId);
    const options = parse(issueMentionSearchSchema, query);
    return this.search(actor, directoryPeople(await this.access.issuePeople(scope), actor, project), options);
  }

  async resolveIssue(actor: Actor, scope: IssueScope, input: unknown) {
    const project = await this.mentionDirectory(actor, scope.projectId);
    const selection = parse(issueMentionResolveSchema, input);
    const people = await this.access.issuePeople(scope, this.db.pool, selection.teamIds ? undefined : selection.ids);
    return this.resolve(actor, directoryPeople(people, actor, project), selection);
  }

  private async draftScope(
    actor: Actor, projectId: string, draft: {parentId?: string; assigneeId?: string},
  ) {
    const permittedProject = await this.mentionDirectory(actor, projectId);
    const {parentId, assigneeId} = draft;
    if (parentId && !(await this.access.can(actor, 'issue.view', {projectId, issueId: parentId})))
      throw new ApiError(404, 'NOT_FOUND', 'Parent issue not found');
    if (assigneeId) {
      await this.access.requireProject(actor, 'issue.assign', projectId);
      const {rows: [assignee]} = await this.db.pool.query<{id: string; sysadmin: boolean}>(
        `SELECT id,sysadmin FROM users WHERE id=$1 AND ${selectablePerson('users')}`, [assigneeId],
      );
      if (!assignee || !(await this.access.can({...assignee, sessionId: ''}, 'issue.assignable', {projectId})))
        throw new ApiError(404, 'NOT_FOUND', 'Active assignee not found in project');
    }
    return directoryPeople(this.access.draftIssuePeople({projectId, authorId: actor.id, ...draft}), actor, permittedProject);
  }

  async searchDraft(actor: Actor, projectId: string, query: unknown) {
    const {parentId, assigneeId, ...page} = parse(draftIssueMentionSearchSchema, query);
    return this.search(actor,await this.draftScope(actor, projectId, {parentId, assigneeId}),page);
  }

  async resolveDraft(actor: Actor, projectId: string, input: unknown) {
    const {ids,teamIds,...draft} = parse(draftIssueMentionResolveSchema,input);
    const people = await this.draftScope(actor, projectId, draft);
    return this.resolve(actor,people,{ids,teamIds});
  }
}
