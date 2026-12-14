import {addListRelations} from './reader-list-relations';
import {selectedAttachmentCount} from './attachment-count';
import {details, documentColumns, formatDates, issueKey, joinDetails, joinPointDetails, type IssueDates, type IssueListRow} from './reader-projection';
import {restEntityRef,restInternalId} from '../../core/rest-ids';
import { Inject, Injectable } from '@nestjs/common';
import {
  idSchema, issueKeySchema, issueListSchema, issuePickerSearchSchema,
  type Actor, type AppLocale, type Issue, type IssueListGrouping, type IssueListItem, type IssueOptions, type IssuePage,
  type IssueSearchResult,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, parse, resourceNotFound, visibleIssues } from '../../core';
import { queryPage } from '../../core/pagination';
import {constantText, localeSql} from '../../core/issue-constant-text';
import { documentMarkdown, storedDocument, storedText, type StoredText } from './documents';
import { presentIssueExtensions, presentIssueListGroups, selectIssueExtensions, selectedIssueExtensions, type SelectedIssueExtensions } from './extensions';
import { issueAlias, issueKeyParts } from './key-lookup';
import { issueMentionNames, presentIssueMentions } from './mention-people';
import { IssueViewRecording } from './view-recording';
import { pointVisibility } from './point-visibility';

export type IssueConnection = Pick<PoolClient, 'query'>;
export const missingIssue = () => new ApiError(404, 'NOT_FOUND', 'Issue not found');

export { defaultIssueVisibility, registerIssueVisibility, visibleIssues } from '../../core';

type IssueRow = Omit<Issue, 'actions' | 'archivedAt' | 'descriptionDocument' | keyof IssueDates> & IssueDates & {version:string; archivedAt: Date | null; descriptionDoc: unknown; descriptionPlain: boolean; uncheckedMentions: boolean; selectedAttachments: number; selectedExtensions: Record<string, unknown>};
export type FoundIssue = Omit<Issue, 'actions' | 'descriptionDocument'> & SelectedIssueExtensions & {stored: StoredText; version:string; [selectedAttachmentCount]: number};
const issueOrder: Record<IssuePage['sort'], {column: string; join?: string}> = {
  category: {column:'lower(c.name)',join:'LEFT JOIN issue_categories category_link ON category_link.issue_id=i.id LEFT JOIN project_issue_categories c ON c.id=category_link.category_id'},
  number: {column:'i.number'}, title: {column:'i.title'},
  status: {column:'s.position', join:'JOIN issue_statuses s ON s.id=i.status_id'},
  assignee: {column:'u.name', join:'LEFT JOIN users u ON u.id=i.assignee_id'},
  type: {column:'t.position', join:'JOIN issue_types t ON t.id=i.type_id'},
  priority: {column:'r.position', join:'JOIN issue_priorities r ON r.id=i.priority_id'},
  dueDate: {column:'i.due_date'}, createdAt: {column:'i.created_at'}, updatedAt: {column:'i.updated_at'},
  resolvedAt: {column:'i.resolved_at'}, rank: {column:'i.board_rank'},
};
const groupExtensions: Partial<Record<IssueListGrouping, string>> = {
  sprint: 'sprint', category: 'category', component: 'components', version: 'fixVersions', affectedVersion: 'affectedVersions',
};
function issueGroups(issue: IssueListItem, grouping: IssueListGrouping) {
  switch (grouping) {
    case 'labels': return issue.labels.map(name => ({id: name, name}));
    case 'epic': return issue.epic ? [{id: issue.epic.id, name: issue.epic.title}] : [];
    case 'parent': return issue.groupValues ?? [];
    case 'assignee':
    case 'status':
    case 'priority':
    case 'type': {
      const option = issue[grouping];
      return option ? [{id: option.id, name: option.name}] : [];
    }
    default: return [];
  }
}
function storedIssue({archived,archivedAt,descriptionDoc,descriptionPlain,uncheckedMentions,selectedAttachments,selectedExtensions,...issue}:IssueRow):FoundIssue {
  const stored = storedText(issue.description, descriptionDoc, uncheckedMentions, descriptionPlain);
  return formatDates({...issue,[selectedAttachmentCount]:selectedAttachments,[selectedIssueExtensions]:selectedExtensions,
    description:documentMarkdown(stored, issue.key),stored,
    ...(archived && {archived}), ...(archivedAt && {archivedAt:archivedAt.toISOString()})});
}

function titlePattern(text: string) {
  return '%' + text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_') + '%';
}

@Injectable()
export class IssueReader {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueViewRecording) private readonly views: IssueViewRecording,
  ) {}

  async find(
    actor: Actor,
    selector: {key: string} | {id: string},
    client: IssueConnection = this.db.pool,
    lock = false,
    includeDeleted = false,
    includeArchived = false,
  ): Promise<FoundIssue> {
    if (lock) {
      const before = await this.find(actor, selector, client, false, includeDeleted, includeArchived);
      return this.lockVisible(actor,before,client,includeDeleted,includeArchived);
    }
    const visible = this.access.visibleIssueSelection(actor, includeDeleted || includeArchived, true);
    const byKey = 'key' in selector;
    const values = byKey ? issueKeyParts(selector.key) : [parse(idSchema, selector.id)];
    const first = '$' + (visible.values.length + 1);
    const second = '$' + (visible.values.length + 2);
    // Resolve the unique key before joining the card fields. With stale
    // statistics a status join can otherwise scan the project's rank index.
    const predicate = byKey
      ? `i.project_id=(SELECT id FROM projects WHERE key=${first}) AND i.number=${second}` : `i.id=${first}`;
    const language = '$' + (visible.values.length + values.length + 1) + '::text';
    const {rows: [row]} = await client.query<IssueRow>(
      `WITH selected_issues AS MATERIALIZED (
         SELECT i.* FROM issues i WHERE ${predicate}
       )
       SELECT ${details(language)},${documentColumns(language)},${selectIssueExtensions()}
       FROM (${visible.sql}) i ${joinPointDetails} LEFT JOIN issue_resolutions res ON res.id=i.resolution_id
       ${includeArchived && !includeDeleted ? 'WHERE i.deleted_at IS NULL' : ''}`,
      [...visible.values, ...values, actor.language ?? null],
    );
    if (!row) {
      const alias = byKey && await issueAlias(selector.key, client);
      if (alias) return this.find(actor, {id:alias}, client, false, includeDeleted, includeArchived);
      throw missingIssue();
    }
    return storedIssue(row);
  }

  async bulk(actor:Actor, ids:readonly (string|null)[], client:IssueConnection, extensions?:ReadonlySet<string>, includeActions = false) {
    const targets = [...new Set(ids.filter((id):id is string=>id !== null))];
    const positions = new Map<number,string>();
    if (!targets.length) return {positions,items:[]};
    const visible = this.access.visibleIssueSelection(actor, true);
    const targetParam = '$' + (visible.values.length+1) + '::uuid[]';
    const language = localeSql(actor.language);
    // Resolve each requested ID before joining the card fields. An array
    // predicate alone can still choose an unrelated index with stale statistics.
    const selection = `WITH selected_issues AS MATERIALIZED (
      SELECT i.* FROM (SELECT DISTINCT unnest(${targetParam}) AS id) requested
      JOIN LATERAL (SELECT * FROM issues WHERE id=requested.id LIMIT 1) i ON true
    )`;
    const {rows} = await client.query<IssueRow>(`
      ${selection}
      SELECT ${details(language)},${documentColumns(language)},${selectIssueExtensions(extensions)}
      FROM (${visible.sql}) i ${joinDetails} LEFT JOIN issue_resolutions res ON res.id=i.resolution_id
      WHERE i.deleted_at IS NULL`,[...visible.values,targets]);
    const parents = [...new Set(rows.flatMap(({parentId})=>parentId ? [parentId] : []))];
    const visibleParents = new Map<string,boolean>();
    if (parents.length) {
      const {rows} = await client.query<{id:string;archived:boolean}>(
        `${selection} SELECT id,archived_at IS NOT NULL AS archived FROM (${visible.sql}) parent
          WHERE deleted_at IS NULL`,[...visible.values,parents],
      );
      for (const row of rows) visibleParents.set(row.id,row.archived);
    }
    const byId = new Map(rows.map(row=>[row.id,row]));
    const found = targets.sort().flatMap(id=>{
      const row = byId.get(id);
      if (!row) return [];
      const parent = row.parentId && visibleParents.get(row.parentId);
      const parentId = parent===false || (parent===true && row.archivedAt) ? row.parentId : null;
      const {stored,...issue} = storedIssue({...row,parentId});
      return [{...issue,descriptionDocument:storedDocument(stored)}];
    });
    for (const [position,id] of ids.entries()) if (id && byId.has(id)) positions.set(position,id);
    const projection = new Map(rows.map(row => [row.id,row.selectedExtensions]));
    const presented = await presentIssueExtensions(found,actor,client,this.access,false,extensions,projection);
    const active = includeActions ? await this.access.issueActionMatrix(actor,
      presented.filter(issue=>!issue.archivedAt).map(({id})=>id),client) : undefined;
    const archived = includeActions ? await this.access.issueActionMatrix(actor,
      presented.filter(issue=>issue.archivedAt).map(({id})=>id),client,'read') : undefined;
    const texts = presented.map(({id,projectId,descriptionDocument})=>({issueId:id,projectId,document:descriptionDocument}));
    const names = includeActions ? await issueMentionNames(client,this.access,actor,texts) : undefined;
    const items = presented.map((issue,index)=>({...issue,
      ...(names && presentIssueMentions(texts[index]!,names)),
      actions:(issue.archivedAt ? archived : active)?.get(issue.id) ?? [],
    }));
    return {positions,items};
  }

  async restReference(ref:string,client:IssueConnection = this.db.pool) {
    return restEntityRef.safeParse(ref).success ? {id:await restInternalId(client,'issues',ref)} : {key:ref};
  }

  async lockVisible(actor:Actor,issue:FoundIssue,client:IssueConnection,includeDeleted = false,includeArchived = false) {
    await client.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[issue.id]);
    return this.find(actor,{id:issue.id},client,false,includeDeleted,includeArchived);
  }

  async lockVisibleInProject(actor: Actor, target: {id: string; projectId: string}, client: IssueConnection) {
    const point = pointVisibility(this.access, actor, parse(idSchema, target.id), target.projectId);
    const locked = await client.query(
      `${point.source} SELECT id FROM issues WHERE id=${point.id} AND project_id=${point.project}
       AND EXISTS (${point.visible}) FOR UPDATE`, point.values,
    );
    if (!locked.rowCount) throw missingIssue();
    return this.find(actor, target, client);
  }

  findReadable(actor: Actor, selector: {key: string} | {id: string}, client: IssueConnection = this.db.pool) {
    return this.find(actor, selector, client, false, false, true);
  }

  async projectMoveSummaries(actor: Actor, ids: readonly string[], client: IssueConnection) {
    const visible = visibleIssues(this.access,actor);
    const {rows} = await client.query<IssueListRow>(`SELECT ${details(localeSql(actor.language))} FROM (${visible.sql}) i ${joinDetails}
      WHERE i.id=ANY($${visible.values.length+1}::uuid[])`,[...visible.values,ids]);
    return rows.map(formatDates);
  }

  async detail(actor: Actor, selector: {key: string} | {id: string}, client: IssueConnection = this.db.pool, includeArchived = false): Promise<Issue> {
    const row = await this.find(actor, selector, client, false, false, includeArchived);
    const inPool = client === this.db.pool;
    const allowed = () => this.access.issueActions(actor,{projectId:row.projectId,issueId:row.id},client,
      row.archivedAt ? 'read' : 'action');
    const present = async () => {
      const parentId = row.parentId && await this.canRead(actor,row.parentId,null,false,client,!!row.archivedAt)
        ? row.parentId : null;
      const {stored,...issue} = row;
      const document = storedDocument(stored);
      const projection = new Map([[row.id,row[selectedIssueExtensions] ?? {}]]);
      const [detail] = await presentIssueExtensions([{...issue,descriptionDocument:document,parentId}],
        actor,client,this.access,inPool,undefined,projection);
      const text = {issueId:row.id,projectId:row.projectId,document};
      const names = await issueMentionNames(client,this.access,actor,[text],includeArchived);
      return {...detail!,...presentIssueMentions(text,names)};
    };
    const [actions,detail] = inPool ? await Promise.all([allowed(),present()]) : [await allowed(),await present()];
    return {...detail,actions};
  }

  async view(actor: Actor, target: {id: string}, record: boolean) {
    const issue = await this.detail(actor, target, undefined, true);
    if (record && actor.sessionId && !actor.token) this.views.remember(actor.id, issue.id);
    return issue;
  }

  async canRead(
    actor: Actor,
    issueId: string,
    projectId: string | null,
    includeDeleted = false,
    client: IssueConnection = this.db.pool,
    includeArchived = false,
  ) {
    const point = pointVisibility(this.access, actor, issueId, projectId, includeDeleted, includeArchived);
    const result = await client.query(point.source + ' ' + point.visible, point.values);
    return !!result.rowCount;
  }

  private async categoryIssueScope(actor: Actor, projectId: string, client: IssueConnection) {
    const groups = !actor.anonymous && !actor.readProjectId && this.access.issueVisibilityGroups(actor, projectId);
    if (groups) {
      const {rows: [audience]} = await client.query<{project_wide: boolean; author: boolean; assignee: boolean; security_levels: string[]}>(
        groups.sql, groups.values,
      );
      if (audience) return {
        // The issue lookup must stay independent of the project and audience checks.
        // With stale statistics those checks can otherwise drive a project scan for each link.
        rows: `(SELECT id,project_id,deleted_at,archived_at,security_level_id,author_id,assignee_id
          FROM issues WHERE id=l.issue_id OFFSET 0) candidate`,
        values: [actor.id, audience.project_wide, audience.author, audience.assignee, audience.security_levels],
        filter: `candidate.deleted_at IS NULL AND candidate.archived_at IS NULL
          AND (candidate.security_level_id IS NULL OR candidate.security_level_id=ANY($5::uuid[]))
          AND ($2::boolean OR ($3::boolean AND candidate.author_id=$1) OR ($4::boolean AND candidate.assignee_id=$1))`,
      };
    }
    const visible = visibleIssues(this.access, actor);
    return {rows: `(${visible.sql}) candidate`, values: visible.values, filter: 'candidate.id=l.issue_id'};
  }

  private async categoryPage(actor: Actor, projectId: string, categoryId: string, page: IssuePage) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const scope = await this.categoryIssueScope(actor, projectId, client);
      const values: unknown[] = [...scope.values];
      const category = '$' + values.push(categoryId);
      const project = '$' + values.push(projectId);
      const byNumber = page.sort === 'number';
      const selection = page.ids ? `AND l.issue_id=ANY($${values.push(page.ids)}::uuid[])` : '';
      // Seek the category membership index before the ordered point checks.
      // Bulk imports can leave category cardinality badly underestimated.
      await client.query('SET LOCAL enable_sort=off');
      const result = await queryPage<{id: string; number?: number}>(this.db, {
        sql: `SELECT l.issue_id AS id,l.issue_number AS number
          FROM issue_categories l CROSS JOIN LATERAL (
            SELECT 1 FROM ${scope.rows} WHERE candidate.project_id=${project} AND ${scope.filter} LIMIT 1
          ) admitted
          WHERE l.category_id=${category} ${selection}`,
        values,
        cursorContext: 'category:' + projectId + ':' + categoryId + ':' + page.sort,
      }, page, {keys: byNumber ? [{column: 'number', direction: page.direction}] : [], id: {column: 'id', direction: page.direction}}, client);
      await client.query('RESET enable_sort');
      if (!result.items.length) return {...result, items: []};
      const visible = visibleIssues(this.access, actor);
      const selected = '$' + (visible.values.length + 1);
      const parent = `CASE WHEN i.parent_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM (${visible.sql}) visible_parent WHERE visible_parent.id=i.parent_id
      ) THEN i.parent_id END`;
      const {rows} = await client.query<IssueListRow>(`SELECT ${details(localeSql(actor.language),parent)}
        FROM unnest(${selected}::uuid[]) WITH ORDINALITY page(id,position)
        CROSS JOIN LATERAL (SELECT * FROM issues chosen WHERE chosen.id=page.id LIMIT 1) i
        ${joinDetails} ORDER BY page.position`,
      [...visible.values, result.items.map(({id}) => id)]);
      const items = await presentIssueExtensions(rows.map(formatDates), actor, client, this.access);
      return {...result, items};
    });
  }

  async list(actor: Actor, projectId: string, query: unknown) {
    const page = parse(issueListSchema, query);
    const visible = visibleIssues(this.access, actor);
    const values: unknown[] = [...visible.values];
    const project = '$' + values.push(projectId);
    const filters = ['i.project_id=' + project];
    if (page.parentId) {
      const parent = '$' + values.push(page.parentId);
      const {rowCount} = await this.db.pool.query(`SELECT 1 FROM (${visible.sql}) parent
        WHERE parent.project_id=${project} AND parent.id=${parent}`, values);
      if (!rowCount) throw missingIssue();
      filters.push('i.parent_id=' + parent);
    }
    let categoryJoin: string | undefined;
    let categoryColumn: string | undefined;
    if (page.categoryId || page.sort === 'category') {
      const allowed = await this.access.can(actor, 'categories.view', {projectId}, this.db.pool, 'read');
      if (!allowed && page.categoryId) throw resourceNotFound();
      if (!allowed || page.categoryId) categoryColumn = 'NULL::text';
      if (page.categoryId === 'uncategorized') {
        categoryJoin = 'LEFT JOIN issue_categories category_filter ON category_filter.issue_id=i.id';
        filters.push('category_filter.issue_id IS NULL');
      } else if (page.categoryId) {
        const {rowCount} = await this.db.pool.query(
          'SELECT 1 FROM project_issue_categories WHERE project_id=$1 AND id=$2', [projectId,page.categoryId]);
        if (!rowCount) throw resourceNotFound();
        if ((page.sort === 'category' || page.sort === 'number') && !page.parentId && !page.hierarchy &&
            !page.groupBy && !page.statusId && !page.priorityId && !page.typeId && !page.assigneeId && !page.label && !page.q)
          return this.categoryPage(actor, projectId, page.categoryId, page);
        categoryJoin = 'JOIN issue_categories category_filter ON category_filter.issue_id=i.id';
        filters.push('category_filter.category_id=$'+values.push(page.categoryId));
      }
    }
    const roots = page.hierarchy === 'roots';
    if (roots) filters.push('(i.parent_id IS NULL OR i.parent_id NOT IN (SELECT id FROM readable_parents))');
    for (const [column, value] of [
      ['status_id', page.statusId], ['priority_id', page.priorityId],
    ]) {
      if (value) filters.push(`i.${column}=$${values.push(value)}`);
    }
    if (page.typeId) {
      const type = '$' + values.push(page.typeId);
      filters.push(`(i.type_id=${type} OR t.catalogue_id=${type})`);
    }
    const requestedIds = page.ids ? '$' + values.push(page.ids) + '::uuid[]' : undefined;
    if (requestedIds) filters.push(`i.id=ANY(${requestedIds})`);
    if (page.assigneeId)
      filters.push(page.assigneeId === 'unassigned'
        ? 'i.assignee_id IS NULL'
        : `i.assignee_id=$${values.push(page.assigneeId)}`);
    if (page.label) filters.push(`i.labels @> ARRAY[$${values.push(page.label)}]::text[]`);
    if (page.q) {
      const pattern = '$' + values.push(titlePattern(page.q));
      filters.push(`(i.title ILIKE ${pattern} OR i.description ILIKE ${pattern} OR (${issueKey}) ILIKE ${pattern})`);
    }
    const parent = `CASE WHEN i.parent_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM (${visible.sql}) visible_parent WHERE visible_parent.id=i.parent_id
    ) THEN i.parent_id END`;
    const order = issueOrder[page.sort];
    const column = page.sort === 'category' && categoryColumn ? categoryColumn : order.column;
    const join = page.sort === 'category' && categoryColumn ? undefined : order.join;
    const joins = new Set([
      join, categoryJoin,
      page.typeId ? issueOrder.type.join : undefined,
      page.q ? 'JOIN projects p ON p.id=i.project_id' : undefined,
    ]);
    const source = `FROM (${visible.sql}) i`;
    const condition = 'WHERE ' + filters.join(' AND ');
    const visibleById = (id: string) => `JOIN LATERAL (SELECT i.* ${source} WHERE i.id=${id} LIMIT 1) i ON TRUE`;
    const ctes = requestedIds ? [`requested_issues AS MATERIALIZED (
      SELECT i.* FROM (SELECT DISTINCT id FROM unnest(${requestedIds}) AS input(id)) requested
      ${visibleById('requested.id')}
    )`] : [];
    if (roots) {
      const parents = requestedIds
        ? `SELECT DISTINCT parent_id AS id FROM requested_issues WHERE project_id=${project} AND parent_id IS NOT NULL`
        : `SELECT DISTINCT parent_id AS id FROM issues WHERE project_id=${project}
          AND parent_id IS NOT NULL AND deleted_at IS NULL AND archived_at IS NULL`;
      const readableParents = requestedIds
        ? `SELECT i.id FROM referenced_parents parent ${visibleById('parent.id')} WHERE i.project_id=${project}`
        : `SELECT i.id ${source} WHERE i.project_id=${project} AND i.id=ANY(ARRAY(SELECT id FROM referenced_parents))`;
      ctes.push(`referenced_parents AS MATERIALIZED (${parents})`, `readable_parents AS MATERIALIZED (${readableParents})`);
    }
    const pageSource = requestedIds ? 'FROM requested_issues i' : source;
    const result = await queryPage<{id: string; sortValue: string | number | null}>(this.db, {
      with: ctes.length ? 'WITH ' + ctes.join(', ') + ' ' : undefined,
      sql: `SELECT i.id,${column} AS "sortValue" ${pageSource} ${[...joins].filter(Boolean).join(' ')} ${condition}`,
      cursorContext: `SELECT ${details(localeSql(actor.language), parent)},${column} AS "sortValue"
        FROM (${visible.sql}) i ${joinDetails} WHERE ${filters.join(' AND ')}`,
      values,
      ...(page.sort === 'category' && categoryColumn && {constantSortColumns: ['sortValue']}),
    }, page, {
      keys: [{column: 'sortValue', direction: page.direction}],
      id: {column: 'id', direction: page.direction},
    });
    if (!result.items.length) return {...result, items: []};
    // Hydrate the selected page only. Ranking and lookups use a narrow index
    // scan even when a project has just imported all of its issues.
    const requested = result.items.map(({id}) => id);
    const groupedByParent = page.groupBy === 'parent';
    const {rows} = await this.db.pool.query<IssueListRow>(`
      WITH page_issues AS MATERIALIZED (
        SELECT i.* FROM unnest($${visible.values.length+2}::uuid[]) AS requested(id)
        ${visibleById('requested.id')} WHERE i.project_id=${project}
      ), page_parents AS MATERIALIZED (
        SELECT i.id${groupedByParent ? ',i.title' : ''}
        FROM (SELECT DISTINCT parent_id FROM page_issues WHERE parent_id IS NOT NULL) requested
        ${visibleById('requested.parent_id')}
      )
      SELECT ${details(localeSql(actor.language), 'parent.id')}${groupedByParent ? `, CASE WHEN parent.id IS NOT NULL THEN
        jsonb_build_array(jsonb_build_object('id',parent.id,'name',parent.title)) ELSE '[]'::jsonb END AS "groupValues"` : ''}
      FROM page_issues i ${joinDetails}
      LEFT JOIN page_parents parent ON parent.id=i.parent_id`, [...visible.values, projectId, requested]);
    const byId = new Map(rows.map(row => [row.id, row]));
    const ordered = requested.flatMap(id => {
      const row = byId.get(id);
      return row ? [formatDates(row)] : [];
    });
    const selected = page.extensionFields && new Set(page.extensionFields);
    const items: IssueListItem[] = await presentIssueExtensions(ordered, actor, this.db.pool, this.access, !!selected, selected);
    if (items.length && (page.hierarchy || page.parentId || page.epics || page.groupBy === 'epic'))
      await addListRelations(this.db.pool, items, visible, projectId, page);
    if (page.groupBy) {
      const field = groupExtensions[page.groupBy];
      const extensions = field && await presentIssueListGroups(field, ordered, actor, this.db.pool, this.access);
      for (const item of items)
        item.groupValues = extensions ? (extensions.get(item.id) ?? []).map(({id, name}) => ({id, name})) : issueGroups(item, page.groupBy);
    }
    return {...result, items};
  }

  async search(actor: Actor, query: unknown) {
    const page = parse(issuePickerSearchSchema, query);
    const visible = visibleIssues(this.access, actor);
    const values: unknown[] = [...visible.values];
    const filters: string[] = [];
    const types = page.hierarchyLevel === undefined ? '' : ' JOIN issue_types t ON t.id=i.type_id';
    if (page.hierarchyLevel !== undefined) filters.push('t.hierarchy_level=$' + values.push(page.hierarchyLevel));
    if (page.projectId) filters.push('i.project_id=$' + values.push(page.projectId));
    const scope = filters.length ? filters.join(' AND ') + ' AND ' : '';
    const source = `SELECT i.id,i.project_id AS "projectId",i.title,${issueKey} AS key
      FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id${types} WHERE ${scope}`;
    const param = '$' + (values.length + 1);
    const match = issueKeySchema.safeParse(page.q);
    if (match.success && !page.cursor) {
      const [project, number] = issueKeyParts(match.data);
      const {rows} = await this.db.pool.query<IssueSearchResult>(
        `${source}p.key=${param} AND i.number=$${values.length + 2}`,
        [...values, project, number],
      );
      if (rows.length) return {items: rows, nextCursor: null};
      const alias = await issueAlias(match.data, this.db.pool);
      if (alias) {
        const result = await this.db.pool.query<IssueSearchResult>(`${source}i.id=${param}`, [...values, alias]);
        if (result.rowCount) return {items: result.rows, nextCursor: null};
      }
    }
    return queryPage<IssueSearchResult>(this.db, {
      sql: source + (page.q ? `(i.title ILIKE ${param} OR (${issueKey}) ILIKE ${param})` : 'false'),
      values: page.q ? [...values, titlePattern(page.q)] : values,
    }, page, {keys: [{column: 'key'}], id: {column: 'id'}});
  }

  async options(projectId: string, locale?: AppLocale, client:IssueConnection = this.db.pool): Promise<IssueOptions> {
    const language = '$2::text';
    const {rows: [row]} = await client.query<IssueOptions>(
      `SELECT
        (SELECT jsonb_agg(jsonb_build_object('id',t.id,'name',${constantText('t', language, 'name', 'tc')},'position',t.position,
          'epic',t.epic,'subtask',t.subtask,'isDefault',t.is_default,'catalogueId',t.catalogue_id,'hierarchyLevel',t.hierarchy_level,
          'icon',t.icon,'description',${constantText('t', language, 'description', 'tc')}) ORDER BY t.position,t.id)
          FROM issue_types t JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id WHERE t.project_id=$1 AND t.available) AS types,
        (SELECT jsonb_agg(jsonb_build_object('id',id,'name',${constantText('s', language)},'position',position,
          'category',category,'color',color,'isDefault',is_default) ORDER BY position,id)
          FROM issue_statuses s WHERE project_id=$1 AND NOT retiring) AS statuses,
        (SELECT jsonb_agg(jsonb_build_object('id',id,'name',${constantText('r', language)},'position',position,
          'isDefault',is_default,'icon',icon,'color',color,'description',${constantText('r', language, 'description')}) ORDER BY position,id)
          FROM project_issue_priorities r WHERE project_id=$1) AS priorities,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',${constantText('r', language)},'position',position,'version',version,
          'description',${constantText('r', language, 'description')},'legacyKey',legacy_key,'isDefault',is_default) ORDER BY position,id),'[]')
          FROM issue_resolutions r WHERE retired_at IS NULL) AS resolutions,
        (SELECT max(level) FROM issue_hierarchy_levels) AS "topHierarchyLevel"`,
      [projectId, locale ?? null],
    );
    if (!row?.types) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    return row;
  }
}
