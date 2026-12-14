import { Controller, Get, Inject, Injectable, Req } from '@nestjs/common';
import {
  issueKeySchema, pageResultSchema, pageSchema, vcsDevelopmentItemSchema, vcsDevelopmentKindSchema,
  vcsDevelopmentSchema, type Actor, type VcsDevelopment, type VcsDevelopmentItem, type VcsDevelopmentKind,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, UnscopedParams, visibleIssues, type ActorRequest } from '../../core';
import { ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage, queryRelatedPages, signPageCursor, type RelatedPageInput, type SortKey } from '../../core/pagination';
import { IssueReader, IssueScopeErrors } from '../issues';

type Repository = VcsDevelopmentItem['repository'];
const emptyQuery = z.object({}).strict();
type VcsProjects = ReturnType<AccessService['accessibleProjects']>;
type Status = Extract<VcsDevelopmentItem,{kind:'request'}>['status'];
export type VcsDevelopmentRow = {
  id:string; kind:VcsDevelopmentKind; external_id:string; title:string; url:string|null;
  author:string|null; happened_at:Date|null; status:Status|null; reviewers:string[];
  repository:Repository;
};
const displayTransliteration:Readonly<Record<string,string>> = {
  а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'yo',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',
  н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'kh',ц:'ts',ч:'ch',ш:'sh',щ:'shch',ъ:'',
  ы:'y',ь:'',э:'e',ю:'yu',я:'ya',
};
function branchSlug(title:string) {
  return Array.from(title.toLowerCase(),letter=>displayTransliteration[letter] ?? letter).join('')
    .normalize('NFKD').replace(/\p{M}/gu,'').replace(/[^a-z0-9]+/g,'-')
    .replace(/^-|-$/g,'').slice(0,80).replace(/-$/,'') || 'task';
}
function branchLink(repository:Repository & {url:string},key:string,title:string) {
  const slug = branchSlug(title);
  const name = key+'-'+slug;
  const url = new URL(repository.url);
  url.search = '';
  url.hash = '';
  const path = url.pathname.replace(/\/$/,'');
  if (repository.provider==='gitlab') {
    url.pathname = path+'/-/branches/new';
    url.searchParams.set('branch_name',name);
  } else if (repository.provider==='bitbucket') {
    url.pathname = '/branch/create';
    url.searchParams.set('issueKey',key);
    url.searchParams.set('issueSummary',slug);
    url.searchParams.set('issueType','custom');
  } else {
    url.pathname = path+'/branches';
  }
  const {id, name:repositoryName, provider} = repository;
  return {repository:{id,name:repositoryName,provider},name,url:url.href};
}

export function displayDevelopmentItem(row:VcsDevelopmentRow):VcsDevelopmentItem {
  const {id,kind,url,repository} = row;
  const base = {id,url,repository};
  if (kind==='branch') return {...base,kind,name:row.title};
  const time = row.happened_at?.toISOString() ?? null;
  if (kind==='commit')
    return {...base,kind,sha:row.external_id,message:row.title,author:row.author,createdAt:time};
  const number = /\/(\d+)\/?(?:[?#]|$)/.exec(row.url ?? '')?.[1] ?? row.external_id;
  return {...base,kind,number,title:row.title,status:row.status!,author:row.author,updatedAt:time,reviewers:row.reviewers};
}

const projectScopeSql = (allowed:VcsProjects) => allowed.sql.replace(/\$(\d+)/g, (_, index:string) => '$'+(2+Number(index)));
const repoJson = "jsonb_build_object('id',r.id,'name',r.name,'provider',c.provider)";
const itemColumns = `v.id,v.kind,v.external_id,v.title,v.url,v.author,v.happened_at,v.status,v.reviewers`;
const fromLinks = `FROM vcs_issue_links l JOIN vcs_items v ON v.id=l.item_id AND v.kind=l.kind
    JOIN vcs_repositories r ON r.id=v.repository_id JOIN vcs_connections c ON c.id=r.connection_id`;
const linkRows = (scope: string) => `${fromLinks}
    WHERE l.issue_id=$1 AND NOT v.deleted AND l.matched_project_id IN (SELECT id FROM (${scope}) allowed)`;
// The signed cursor context includes this SQL, so the first and later pages share it.
const itemsSql = (scope:string) => `SELECT ${itemColumns},${repoJson} AS repository
        FROM vcs_issue_links l JOIN vcs_items v ON v.id=l.item_id AND v.kind=l.kind
    JOIN vcs_repositories r ON r.id=v.repository_id JOIN vcs_connections c ON c.id=r.connection_id
    WHERE l.issue_id=$1 AND NOT v.deleted AND l.matched_project_id IN (SELECT id FROM (${scope}) allowed) AND l.kind=$2`;
const itemsSort = (kind:VcsDevelopmentKind):{keys:SortKey<VcsDevelopmentRow>[];id:SortKey<VcsDevelopmentRow>} => kind==='branch'
  ? {keys:[{column:'title'}],id:{column:'id'}}
  : {keys:[{column:'happened_at',direction:'desc',nulls:'last'}],id:{column:'id',direction:'desc'}};
const panelLimit = 20;
type PreviewRow = VcsDevelopmentRow & {total:number;cursor_key:string|null};
const issuePath = 'issues/:issueKey/development';

@Injectable()
export class IssueDevelopment {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
  ) {}

  panel(actor:Actor,key:string):Promise<VcsDevelopment> {
    return this.withIssue(actor,key,async (client,issue,allowed)=>{
      const scope = projectScopeSql(allowed);
      // Rank in the same order as the keyset pages and expand only preview rows.
      const {rows:preview} = await client.query<PreviewRow>(
        `WITH links AS MATERIALIZED (
           SELECT item_id,kind,matched_project_id FROM vcs_issue_links WHERE issue_id=$1
         ), allowed_projects AS MATERIALIZED (
           SELECT id FROM (${scope}) allowed WHERE id IN (SELECT matched_project_id FROM links)
         ), ranked AS (
           SELECT v.id,v.kind,count(*) OVER (PARTITION BY v.kind)::int AS total,
             row_number() OVER (PARTITION BY v.kind ORDER BY
               CASE WHEN v.kind='branch' THEN v.title END,
               CASE WHEN v.kind='branch' THEN v.id END,
               v.happened_at DESC NULLS LAST,v.id DESC) AS position
           FROM links l JOIN allowed_projects p ON p.id=l.matched_project_id
           CROSS JOIN LATERAL (
             SELECT id,kind,title,happened_at FROM vcs_items WHERE id=l.item_id AND kind=l.kind AND NOT deleted LIMIT 1
           ) v
         ), first_items AS MATERIALIZED (
           SELECT id,total,position FROM ranked WHERE position<=$2
         )
         SELECT ${itemColumns},${repoJson} AS repository,first.total,
           CASE WHEN v.kind='branch' THEN v.title ELSE v.happened_at::text END AS cursor_key
         FROM first_items first
         CROSS JOIN LATERAL (SELECT * FROM vcs_items WHERE id=first.id LIMIT 1) v
         JOIN vcs_repositories r ON r.id=v.repository_id JOIN vcs_connections c ON c.id=r.connection_id
         ORDER BY v.kind,first.position`,[issue.id,panelLimit+1,...allowed.values],
      );
      const firstPage = async <Kind extends VcsDevelopmentKind>(kind:Kind) => {
        const rows = preview.filter(row=>row.kind===kind);
        const last = rows[panelLimit-1];
        const nextCursor = last && rows.length>panelLimit
          ? await signPageCursor(this.db,itemsSql(scope),itemsSort(kind),[last.cursor_key,last.id],client)
          : null;
        const items = rows.slice(0,panelLimit).map(displayDevelopmentItem)
          .filter((item):item is Extract<VcsDevelopmentItem,{kind:Kind}>=>item.kind===kind);
        return {total:rows[0]?.total ?? 0,items,nextCursor};
      };
      const branches = await firstPage('branch');
      const commits = await firstPage('commit');
      const pullRequests = await firstPage('request');
      const {rows:repositories} = await client.query<(Repository & {url:string})>(
        `SELECT r.id,r.name,c.provider,r.url
          FROM vcs_repository_projects m JOIN vcs_repositories r ON r.id=m.repository_id
          JOIN vcs_connections c ON c.id=r.connection_id WHERE m.project_id=$1 AND r.url IS NOT NULL
            AND c.jira_publisher_id IS NULL ORDER BY r.path,r.id`,[issue.projectId],
      );
      return {
        branches:branches.items,branchTotal:branches.total,branchCursor:branches.nextCursor,commits,pullRequests,
        createBranches:repositories.map(repository=>branchLink(repository,issue.key,issue.title)),
      };
    });
  }

  page(actor:Actor,key:string,kind:VcsDevelopmentKind,page:{limit:number;cursor?:string}) {
    return this.withIssue(actor,key,(client,issue,allowed)=>this.items(client,issue.id,kind,page,allowed));
  }

  private graphScope(actor:Actor,visible:ReturnType<typeof visibleIssues>) {
    const projects = this.access.accessibleProjects(actor,'vcs.view','read');
    const projectSql = projects.sql.replace(/\$(\d+)/g,(_,index:string)=>'$'+(visible.values.length+Number(index)));
    return {
      values:[...visible.values,...projects.values],
      ctes:[`allowed_projects AS MATERIALIZED (${projectSql})`,
        `visible AS NOT MATERIALIZED (${visible.sql})`],
    };
  }

  async graphPages(actor:Actor,kind:VcsDevelopmentKind,pages:readonly (RelatedPageInput & {parentId:string})[],
    visible:ReturnType<typeof visibleIssues>,
  ) {
    const {values,ctes} = this.graphScope(actor,visible);
    const {rows} = await this.db.pool.query<{id:string}>(`
      WITH ${ctes.join(',')} SELECT i.id
      FROM visible i JOIN allowed_projects p ON p.id=i.project_id
      WHERE i.id=ANY($${values.length+1}::uuid[])`,[...values,pages.map(page=>page.parentId)]);
    const allowed = new Set(rows.map(row=>row.id));
    const eligible = pages.filter(page=>allowed.has(page.parentId));
    if (!eligible.length) return pages.map(()=>null);
    const branch = kind==='branch';
    const results = await queryRelatedPages<VcsDevelopmentRow>(this.db,{
      values:[...values,kind],ctes,
      sql:`SELECT ${itemColumns},${repoJson} AS repository ${fromLinks}
        WHERE l.issue_id=requested.parent_id AND l.kind=$${values.length+1} AND NOT v.deleted
          AND l.matched_project_id IN (SELECT id FROM allowed_projects)
          AND EXISTS (SELECT FROM visible i JOIN allowed_projects p ON p.id=i.project_id WHERE i.id=requested.parent_id)`,
    },eligible,itemsSort(kind),[branch ? 'text' : 'timestamptz','uuid']);
    const byPage = new Map(eligible.map((page,i)=>[page,results[i]!]));
    return pages.map(page=>{
      const result = byPage.get(page);
      return result ? {...result,items:result.items.map(displayDevelopmentItem)} : null;
    });
  }

  async graphItems(actor:Actor,targets:readonly {issueId:string;id:string;kind:VcsDevelopmentKind}[],
    visible:ReturnType<typeof visibleIssues>,
  ) {
    const {values,ctes} = this.graphScope(actor,visible);
    const {rows} = await this.db.pool.query<VcsDevelopmentRow & {issueId:string}>(`
      WITH ${ctes.join(',')},requested AS (
        SELECT * FROM jsonb_to_recordset($${values.length+1}::jsonb) r("issueId" uuid,id uuid,kind text)
      )
      SELECT ${itemColumns},${repoJson} AS repository,requested."issueId" ${fromLinks}
      JOIN requested ON requested."issueId"=l.issue_id AND requested.id=l.item_id AND requested.kind=l.kind
      JOIN visible i ON i.id=l.issue_id JOIN allowed_projects p ON p.id=i.project_id
      WHERE NOT v.deleted AND l.matched_project_id IN (SELECT id FROM allowed_projects)`,
      [...values,JSON.stringify(targets)]);
    const byId = new Map(rows.map(row=>[row.issueId+'/'+row.kind+'/'+row.id,displayDevelopmentItem(row)]));
    return targets.map(({issueId,kind,id})=>byId.get(issueId+'/'+kind+'/'+id) ?? null);
  }

  item(actor:Actor,key:string,kind:VcsDevelopmentKind,id:string) {
    return this.withIssue(actor,key,async (client,issue,allowed)=>{
      const {rows:[row]}=await client.query<VcsDevelopmentRow>(
        `SELECT ${itemColumns},${repoJson} AS repository
          ${linkRows(projectScopeSql(allowed))} AND l.kind=$2 AND v.id=$${allowed.values.length+3}`,[issue.id,kind,...allowed.values,id],
      );
      return row ? displayDevelopmentItem(row) : null;
    });
  }

  private async withIssue<T>(
    actor:Actor,key:string,
    read:(client:PoolClient,issue:Awaited<ReturnType<IssueReader['find']>>,allowed:VcsProjects) => Promise<T>,
  ) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue = await this.reader.find(actor,{key},client);
      if (!await this.access.can(actor,'vcs.view',{projectId:issue.projectId},client,'read'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      return read(client,issue,this.access.accessibleProjects(actor,'vcs.view','read'));
    });
  }

  private async items(
    client:PoolClient,issueId:string,kind:VcsDevelopmentKind,page:{cursor?:string;limit:number},allowed:VcsProjects,
  ) {
    const scope = projectScopeSql(allowed);
    const result = await queryPage<VcsDevelopmentRow>(this.db,{
      with:`WITH source_projects AS MATERIALIZED (
        SELECT id FROM (${scope}) allowed WHERE id IN (
          SELECT matched_project_id FROM vcs_issue_links WHERE issue_id=$1 AND kind=$2
        )
      ) `,
      sql:itemsSql('SELECT id FROM source_projects'),
      cursorContext:itemsSql(scope),
      values:[issueId,kind,...allowed.values],
    },page,itemsSort(kind),client);
    return {...result,items:result.items.map(displayDevelopmentItem)};
  }
}

@Controller(issuePath)
@IssueScopeErrors()
@Require('vcs.view','issueKey')
export class VcsDevelopmentController {
  constructor(@Inject(IssueDevelopment) private readonly development:IssueDevelopment) {}
  @Get()
  @ApiResponse(vcsDevelopmentSchema)
  async panel(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,@ApiQuery(emptyQuery) query:unknown):Promise<VcsDevelopment> {
    parse(emptyQuery,query);
    return this.development.panel(req.actor,key);
  }
  @Get(':kind')
  @UnscopedParams('kind')
  @ApiResponse(pageResultSchema(vcsDevelopmentItemSchema))
  async more(
    @Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiParam('kind',vcsDevelopmentKindSchema) kind:string,@ApiQuery(pageSchema) query:unknown,
  ) {
    const itemKind = parse(vcsDevelopmentKindSchema,kind);
    const page = parse(pageSchema,query);
    return this.development.page(req.actor,key,itemKind,page);
  }

}
