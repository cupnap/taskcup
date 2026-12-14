import {siteBaseUrl} from '../../core/site-settings';
import { Inject, Injectable } from '@nestjs/common';
import type { Actor, Page, ReleaseIssue, ReleaseNotes } from '@taskcup/shared';
import { AccessService, Database, visibleDocumentIssueRows, type Transaction } from '../../core';
import {constantText, localeSql} from '../../core/issue-constant-text';
import { queryPage } from '../../core/pagination';
import { visibleIssues, type IssueConnection } from '../issues';
import { findVersion } from './store';

type IssueRow = Omit<ReleaseIssue, 'openPullRequests'> & {number: number; typeOrder: number};

function issueColumns(actor: Actor) {
  const language = localeSql(actor.language);
  return `i.id,p.key||'-'||i.number AS key,i.title,i.number,t.position AS "typeOrder",
          jsonb_build_object('id',t.id,'name',${constantText('t', language, 'name', 'tc')}) AS type,
          jsonb_build_object('name',${constantText('s', language)},'category',s.category) AS status`;
}
const issueCatalogues = 'JOIN projects p ON p.id=i.project_id JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id JOIN issue_statuses s ON s.id=i.status_id';

const htmlEntities: Record<string, string> = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'};
function html(value: string) {
  return value.replace(/[&<>"']/g, c => htmlEntities[c]!);
}

@Injectable()
export class ReleaseDetails {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private read<T>(actor: Actor, projectId: string, operation: (tx: Transaction) => Promise<T>) {
    return this.db.transaction(async tx => {
      await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await this.access.requireProject(actor, 'project.view', projectId, tx.client, undefined, 'read');
      return operation(tx);
    });
  }

  private issueSources(actor: Actor, projectId: string, versionId: string) {
    const scope = visibleIssues(this.access, actor);
    const pageScope = visibleDocumentIssueRows(this.access, actor) ?? scope;
    const project = '$' + (scope.values.length + 1);
    const version = '$' + (scope.values.length + 2);
    const membership = `m.project_id=${project} AND m.version_id=${version} AND m.field='fixVersions'`;
    const values = [...scope.values, projectId, versionId];
    return {
      values,
      notes: `SELECT ${issueColumns(actor)}
        FROM release_issue_versions m JOIN (${scope.sql}) i ON i.id=m.issue_id AND i.project_id=m.project_id
        ${issueCatalogues}
        WHERE ${membership}`,
      // Use the version index to get candidates before applying visibility.
      // Choosing the join order from stale issue or association statistics
      // can scan the whole project and join catalogues before taking the page.
      page: `SELECT i.id,i.number FROM (${pageScope.sql}) i
        WHERE i.id=ANY(ARRAY(SELECT issue_id FROM release_issue_versions m WHERE ${membership}))`,
    };
  }

  issues(actor: Actor, projectId: string, versionId: string, page: {cursor?: string; limit: number}): Promise<Page<ReleaseIssue>> {
    return this.read(actor, projectId, async ({client}) => {
      await findVersion(client, projectId, versionId);
      const sources = this.issueSources(actor, projectId, versionId);
      const result = await queryPage<Pick<IssueRow, 'id' | 'number'>>(
        this.db, {sql: sources.page, values: sources.values, cursorContext: sources.notes}, page,
        {keys: [{column: 'number', direction: 'desc'}], id: {column: 'id'}}, client,
      );
      if (!result.items.length) return {...result, items: []};
      const {rows: details} = await client.query<IssueRow>(
        `SELECT ${issueColumns(actor)} FROM issues i ${issueCatalogues} WHERE i.id=ANY($1::uuid[])`,
        [result.items.map(({id}) => id)],
      );
      const byId = new Map(details.map(row => [row.id, row]));
      const items = result.items.map(({id}) => byId.get(id)!);
      const done = items.filter(({status}) => status.category === 'done').map(({id}) => id);
      const permitted = await this.access.can(actor, 'vcs.view', {projectId}, client, 'read');
      const {rows} = permitted && done.length ? await client.query<{id: string; count: number}>(
        `SELECT l.issue_id AS id,count(*)::int FROM vcs_issue_links l JOIN vcs_items v ON v.id=l.item_id AND v.kind=l.kind
         WHERE l.kind='request' AND l.issue_id=ANY($1::uuid[]) AND l.matched_project_id=$2 AND NOT v.deleted
           AND v.status IN ('open','draft') GROUP BY l.issue_id`,
        [done, projectId],
      ) : {rows: []};
      const counts = new Map(rows.map(({id, count}) => [id, count]));
      return {...result, items: items.map(({number: _number, typeOrder: _typeOrder, ...issue}) =>
        ({...issue, openPullRequests: permitted ? counts.get(issue.id) ?? 0 : null}))};
    });
  }

  async notesVersion(actor: Actor, projectId: string, versionId: string, client: IssueConnection) {
    await this.access.requireProject(actor, 'project.view', projectId, client, undefined, 'read');
    return findVersion(client, projectId, versionId);
  }

  async notesContext(actor: Actor, projectId: string, versionId: string, client: IssueConnection) {
    const version = await this.notesVersion(actor,projectId,versionId,client);
    const {notes: sql, values} = this.issueSources(actor, projectId, versionId);
    const {rows} = await client.query<IssueRow>(`${sql} ORDER BY "typeOrder",i.type_id,i.number,i.id LIMIT 61`, values);
    const fixes=rows.slice(0,60);
    return {
      issueIds:fixes.map(({id})=>id),
      context:{
        version: {name:version.name, description:version.description.slice(0, 4000), releaseDate:version.releaseDate},
        fixes: fixes.map(({key,title,type,status}) => ({key,title,type:type.name,status:status.name})),
        truncated: rows.length > 60,
      },
    };
  }

  notes(actor: Actor, projectId: string, versionId: string, format: ReleaseNotes['format']): Promise<ReleaseNotes> {
    return this.read(actor, projectId, async ({client}) => {
      const version = await findVersion(client, projectId, versionId);
      const {notes, values} = this.issueSources(actor, projectId, versionId);
      const {rows} = await client.query<IssueRow>(`${notes} ORDER BY "typeOrder",i.type_id,i.number`, values);
      const groups = new Map<string, {name: string; issues: IssueRow[]}>();
      for (const issue of rows) {
        const {id, name} = issue.type;
        let group = groups.get(id);
        if (!group) groups.set(id, group = {name, issues: []});
        group.issues.push(issue);
      }
      const sections = [...groups.values()];
      if (format === 'html') {
        const origin = await siteBaseUrl(client);
        const title = `<h1>${html(version.name)}</h1>`;
        const body = sections.map(({name, issues}) => [
          `<h2>${html(name)}</h2>`, '<ul>',
          ...issues.map(issue => {
            const url = origin + '/browse/' + encodeURIComponent(issue.key);
            return `<li><a href="${html(url)}">${html(issue.key)}</a> ${html(issue.title)}</li>`;
          }),
          '</ul>',
        ].join('\n'));
        return {format, content: [title, ...body].join('\n')};
      }
      const body = sections.map(({name, issues}) => [name, ...issues.map(issue => `- ${issue.key} ${issue.title}`)].join('\n'));
      return {format, content: [version.name, ...body].join('\n\n')};
    });
  }
}
