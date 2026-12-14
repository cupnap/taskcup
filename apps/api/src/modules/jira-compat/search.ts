import {Inject,Injectable} from '@nestjs/common';
import {plainTextDocument,type Actor,type RichDocument} from '@taskcup/shared';
import {AccessService,Database,visibleIssues} from '../../core';
import {restExternalIds} from '../../core/rest-ids';
import {QueryService} from '../query';
import {storedDocument,storedText} from '../issues';
import {expansions,issueView,selectFields,type ApiVersion,type IssueData} from './presentation';
import type {JiraSearch} from './schemas';

type SearchRow = Omit<IssueData,'descriptionDocument'|'createdAt'|'updatedAt'|'resolvedAt'> & {
  description:string; descriptionDoc:RichDocument|null; descriptionPlain:boolean;
  createdAt:Date;updatedAt:Date;resolvedAt:Date|null;
};
@Injectable()
export class JiraSearchService {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(QueryService) private readonly query:QueryService,
  ) {}

  async search(actor:Actor,version:ApiVersion,input:JiraSearch,enhanced:boolean,signal:AbortSignal) {
    const {jql:q,startAt,maxResults,nextPageToken,fields,expand} = input;
    const selected = selectFields(fields);
    const metadata = expansions(expand);
    const page = maxResults
      ? await this.query.cursorKeys(actor,{q,limit:maxResults,cursor:nextPageToken},!enhanced,signal,startAt)
      : {ids:[],nextCursor:null,count:enhanced ? undefined : (await this.query.count(actor,q,signal)).count};
    const rows = await this.readIssues(actor,page.ids,selected.has('description'),selected.has('parent'));
    const external = version===3 && await restExternalIds(this.db.pool,'issues',rows.flatMap(row=>[row.id,...(row.parentId ? [row.parentId] : [])]));
    const issues = rows.map(row=>issueView(version,{
      ...row,id:external ? external.get(row.id)! : row.id,
      parentId:row.parentId && external ? external.get(row.parentId) ?? null : row.parentId,
      descriptionDocument:selected.has('description')
        ? storedDocument(storedText(row.description,row.descriptionDoc,undefined,row.descriptionPlain))
        : plainTextDocument(''),
      createdAt:row.createdAt.toISOString(),updatedAt:row.updatedAt.toISOString(),resolvedAt:row.resolvedAt?.toISOString() ?? null,
    },selected,metadata));
    return {
      ...(enhanced ? {isLast:!page.nextCursor} : {startAt,maxResults,total:page.count}),
      issues,...(page.nextCursor && {nextPageToken:page.nextCursor}),
    };
  }

  private async readIssues(actor:Actor,ids:readonly string[],description:boolean,parent:boolean) {
    if (!ids.length) return [];
    const visible = visibleIssues(this.access,actor);
    const param = '$'+(visible.values.length+1);
    const matches = (ids:string) => visible.byIssueIds?.(ids,undefined,true) ??
      `SELECT * FROM (${visible.sql}) issue WHERE issue.id=ANY(${ids})`;
    const parents = parent ? `, parents AS MATERIALIZED (
      SELECT peer.id FROM (${matches('(SELECT array_agg(DISTINCT parent_id) FROM selected WHERE parent_id IS NOT NULL)')}) peer
    )` : '';
    const {rows} = await this.db.pool.query<SearchRow>(`
      WITH selected AS MATERIALIZED (${matches(param+'::uuid[]')})${parents}
      SELECT i.id, i.title, p.key||'-'||i.number AS key, i.labels, i.due_date::text AS "dueDate",
        i.created_at AS "createdAt", i.updated_at AS "updatedAt", i.resolved_at AS "resolvedAt",
        jsonb_build_object('id',p.id,'key',p.key,'name',p.name) AS project,
        jsonb_build_object('id',t.id,'name',t.name,'subtask',t.subtask) AS type,
        jsonb_build_object('id',s.id,'name',s.name,'category',s.category) AS status,
        jsonb_build_object('id',r.id,'name',r.name) AS priority,
        CASE WHEN res.id IS NOT NULL THEN jsonb_build_object('id',res.id,'name',res.name) END AS resolution,
        jsonb_build_object('id',u.id,'name',u.name,'active',u.active) AS author,
        CASE WHEN a.id IS NOT NULL THEN jsonb_build_object('id',a.id,'name',a.name,'active',a.active) END AS assignee,
        ${description ? 'i.description,i.description_doc AS "descriptionDoc",i.description_plain AS "descriptionPlain"' :
          'NULL AS description,NULL AS "descriptionDoc",false AS "descriptionPlain"'},
        ${parent ? 'parents.id' : 'NULL'} AS "parentId"
      FROM unnest(${param}::uuid[]) WITH ORDINALITY AS page(id,position)
      JOIN selected i ON i.id=page.id ${parent ? 'LEFT JOIN parents ON parents.id=i.parent_id' : ''}
      JOIN projects p ON p.id=i.project_id
      JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id
      JOIN issue_priorities r ON r.id=i.priority_id LEFT JOIN issue_resolutions res ON res.id=i.resolution_id
      JOIN users u ON u.id=i.author_id LEFT JOIN users a ON a.id=i.assignee_id
      ORDER BY page.position`,[...visible.values,ids]);
    return rows;
  }
}
