import {
  type Actor, type Issue, type IssueLink, type Page, type Project, type TeamSummary,
} from '@taskcup/shared';
import {visibleIssues, type AccessService,type Database} from '../../core';
import {commentAudienceCte, commentAudienceSql, commentProjectKeys} from '../../core/comment-audience';
import {siteDirectoryFilter} from '../../core/guest-access';
import {queryRelatedPages} from '../../core/pagination';
import {issueKeyParts, presentText, storedText} from '../issues';
import {GraphBatch} from './batch';

export type Selector = {id:string}|{key:string};
export type PageInput = {limit:number;cursor?:string};
export type IssueHead = Pick<Issue,'id'|'key'|'title'|'projectId'>;
export type GraphProject = Pick<Project,'id'|'key'|'name'|'description'|'archived'>;
export type GraphTeam = Pick<TeamSummary,'id'|'name'|'description'>;
export type GraphComment = {id:string;issueId:string;body:string;createdAt:string;editedAt:string|null};
type GraphStatus = Pick<Issue['status'],'id'|'name'|'category'>;
type RelatedPage = {id:string;page:PageInput};
type TextRow = {key:string;text:string;document:unknown};
type CommentRow = TextRow & {id:string;issueId:string;createdAt:Date;editedAt:Date|null};

const issueColumns = `i.id,i.project_id AS "projectId",p.key || '-' || i.number AS key,i.title`;
const recent = {keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
const commentColumns = `c.id,c.issue_id AS "issueId",p.key || '-' || own.number AS key,
  c.created_at AS "createdAt",c.edited_at AS "editedAt",c.body AS text,c.body_doc AS document`;

function comment({id,issueId,createdAt,editedAt,...text}:CommentRow):GraphComment {
  return {id,issueId,createdAt:createdAt.toISOString(),editedAt:editedAt?.toISOString() ?? null,body:markdown(text)};
}
function markdown(row:TextRow) {
  return presentText(storedText(row.text,row.document),row.key).markdown;
}

export class GraphReads {
  readonly issues = new GraphBatch((keys:readonly Selector[])=>this.findIssues(keys));
  readonly projects = new GraphBatch((keys:readonly Selector[])=>this.findProjects(keys));
  readonly teams = new GraphBatch((ids:readonly string[])=>this.findTeams(ids));
  readonly issueTeams = new GraphBatch((ids:readonly string[])=>this.findTeams(ids,true));
  readonly descriptions = new GraphBatch((ids:readonly string[])=>this.readIssueValues<TextRow>(
    ids,'p.key || \'-\' || i.number AS key,i.description AS text,i.description_doc AS document',
    'JOIN projects p ON p.id=i.project_id',
  ).then(rows=>rows.map(row=>row && markdown(row))));
  readonly statuses = new GraphBatch((ids:readonly string[])=>this.readIssueValues<GraphStatus>(
    ids,'s.id,s.name,s.category','JOIN issue_statuses s ON s.id=i.status_id',
  ));
  readonly parents = new GraphBatch((ids:readonly string[])=>this.findParents(ids));
  readonly children = new GraphBatch((pages:readonly RelatedPage[])=>this.readChildren(pages));
  readonly links = new GraphBatch((pages:readonly RelatedPage[])=>this.readLinks(pages));
  readonly comments = new GraphBatch((pages:readonly RelatedPage[])=>this.readComments(pages));
  readonly commentNodes = new GraphBatch((ids:readonly {issueId:string;id:string}[])=>this.findComments(ids));
  readonly projectIssues = new GraphBatch((pages:readonly RelatedPage[])=>this.readProjectIssues(pages));
  readonly teamIssues = new GraphBatch((pages:readonly RelatedPage[])=>this.readTeamIssues(pages));
  private canReadTeams?:Promise<boolean>;

  constructor(
    private readonly db:Database,
    private readonly access:AccessService,
    private readonly actor:Actor,
  ) {}

  issueScope(includeArchived=true) {
    return visibleIssues(this.access,this.actor,includeArchived);
  }

  private async readable(includeArchived=true) {
    const {sql,values} = this.issueScope(includeArchived);
    return {
      cte:`visible AS NOT MATERIALIZED (SELECT i.* FROM (${sql}) i WHERE i.deleted_at IS NULL)`,
      values,
    };
  }

  private async findIssues(selectors:readonly Selector[]) {
    const {cte,values} = await this.readable();
    const requested = selectors.map((selector,pos)=>{
      if ('id' in selector) return {pos,id:selector.id};
      const [key,number] = issueKeyParts(selector.key);
      return {pos,key,number};
    });
    const {rows} = await this.db.pool.query<IssueHead & {pos:number}>(`
      WITH ${cte},requested AS (
        SELECT * FROM jsonb_to_recordset($${values.length+1}::jsonb)
          AS r(pos integer,id uuid,key text,number integer)
      )
      SELECT r.pos,candidate.* FROM requested r CROSS JOIN LATERAL (
        SELECT ${issueColumns} FROM (
          SELECT r.id,0 AS preference WHERE r.id IS NOT NULL
          UNION ALL
          SELECT issue.id,1 FROM projects p JOIN issues issue ON issue.project_id=p.id AND issue.number=r.number WHERE p.key=r.key
          UNION ALL
          SELECT a.issue_id,2 FROM projects p JOIN issue_ops_key_aliases a ON a.project_id=p.id AND a.number=r.number WHERE p.key=r.key
        ) match JOIN LATERAL (SELECT * FROM visible v WHERE v.id=match.id LIMIT 1) i ON true
        JOIN projects p ON p.id=i.project_id ORDER BY match.preference LIMIT 1
      ) candidate`,[...values,JSON.stringify(requested)]);
    const byPosition = new Map(rows.map(({pos,...issue})=>[pos,issue]));
    return selectors.map((_,pos)=>byPosition.get(pos) ?? null);
  }

  private async findProjects(selectors:readonly Selector[]) {
    const allowed = this.access.accessibleProjects(this.actor,'project.view','read');
    const ids = selectors.flatMap(selector=>'id' in selector ? [selector.id] : []);
    const keys = selectors.flatMap(selector=>'key' in selector ? [selector.key] : []);
    const {rows} = await this.db.pool.query<GraphProject>(`
      SELECT p.id,p.key,p.name,p.description,p.archived
      FROM (${allowed.sql}) allowed JOIN projects p ON p.id=allowed.id
      WHERE p.id=ANY($${allowed.values.length+1}::uuid[]) OR p.key=ANY($${allowed.values.length+2}::text[])
    `,[...allowed.values,ids,keys]);
    const results = new Map(rows.flatMap(project=>[[project.id,project] as const,[project.key,project] as const]));
    return selectors.map(selector=>results.get('id' in selector ? selector.id : selector.key) ?? null);
  }

  private async findTeams(ids:readonly string[],byIssue=false) {
    this.canReadTeams ??= this.access.can(this.actor,'teams.view',{},undefined,'read');
    if (!await this.canReadTeams) return ids.map(()=>null);
    const scope = byIssue ? await this.readable() : undefined;
    const {cte,values} = scope ?? {cte:'',values:[]};
    const {rows} = await this.db.pool.query<GraphTeam & {requested:string}>(`
      ${scope ? 'WITH '+cte : ''}
      SELECT t.id,t.name,t.description,${byIssue ? 'i.id' : 't.id'} AS requested
      FROM ${byIssue ? `unnest($${values.length+1}::uuid[]) r(id)
        JOIN LATERAL (SELECT v.id,v.team_id FROM visible v WHERE v.id=r.id LIMIT 1) i ON true
        JOIN teams t ON t.id=i.team_id` : 'teams t'}
      WHERE t.archived_at IS NULL AND ${siteDirectoryFilter('$'+(byIssue ? values.length+2 : 2))}
        ${byIssue ? '' : 'AND t.id=ANY($1::uuid[])'}`,
      byIssue ? [...values,ids,this.actor.id] : [ids,this.actor.id]);
    const results = new Map(rows.map(({requested,...team})=>[requested,team]));
    return ids.map(id=>results.get(id) ?? null);
  }

  private async readIssueValues<T extends Record<string,unknown>>(ids:readonly string[],columns:string,join:string) {
    const {cte,values} = await this.readable();
    const {rows} = await this.db.pool.query<T & {requested:string}>(`
      WITH ${cte}
      SELECT i.id AS requested,${columns}
      FROM unnest($${values.length+1}::uuid[]) r(id)
      JOIN LATERAL (SELECT * FROM visible v WHERE v.id=r.id LIMIT 1) i ON true
      ${join}`,[...values,ids]);
    const results = new Map(rows.map(row=>[row.requested,row]));
    return ids.map(id=>results.get(id) ?? null);
  }

  private async findParents(ids:readonly string[]) {
    const {cte,values} = await this.readable();
    const {rows} = await this.db.pool.query<IssueHead & {child:string}>(`
      WITH ${cte}
      SELECT child.id AS child,${issueColumns}
      FROM unnest($${values.length+1}::uuid[]) r(id)
      JOIN LATERAL (SELECT v.id,v.parent_id,v.archived_at FROM visible v WHERE v.id=r.id LIMIT 1) child ON true
      JOIN LATERAL (SELECT * FROM visible v WHERE v.id=child.parent_id
        AND (child.archived_at IS NOT NULL OR v.archived_at IS NULL) LIMIT 1) i ON true
      JOIN projects p ON p.id=i.project_id`,[...values,ids]);
    const results = new Map(rows.map(({child,...issue})=>[child,issue]));
    return ids.map(id=>results.get(id) ?? null);
  }

  private related(pages:readonly RelatedPage[],context:string) {
    return pages.map(({id,page})=>({...page,parentId:id,cursorContext:context+'/'+id}));
  }

  private async readProjectIssues(pages:readonly RelatedPage[]) {
    const {cte,values} = await this.readable(false);
    return queryRelatedPages<IssueHead & {number:number}>(this.db,{
      sql:`SELECT ${issueColumns},i.number FROM visible i JOIN projects p ON p.id=i.project_id
        WHERE i.project_id=requested.parent_id`,
      values,ctes:[cte],
    },this.related(pages,'graphql.project.issues'),{keys:[{column:'number',direction:'desc'}],id:{column:'id',direction:'desc'}},
    ['integer','uuid']);
  }

  private async readTeamIssues(pages:readonly RelatedPage[]) {
    const {cte,values} = await this.readable(false);
    return queryRelatedPages<IssueHead & {createdAt:Date}>(this.db,{
      sql:`SELECT ${issueColumns},i.created_at AS "createdAt"
        FROM visible i JOIN projects p ON p.id=i.project_id
        WHERE i.team_id=requested.parent_id AND EXISTS (
          SELECT FROM teams t WHERE t.id=requested.parent_id AND t.archived_at IS NULL
        )`,
      values,ctes:[cte],
    },this.related(pages,'graphql.team.issues'),{
      keys:[{column:'createdAt',direction:'desc',nulls:'last'}],id:{column:'id',direction:'desc'},
    },['timestamptz','uuid']);
  }

  private async readChildren(pages:readonly RelatedPage[]) {
    const {cte,values} = await this.readable();
    return queryRelatedPages<IssueHead & {number:number}>(this.db,{
      sql:`SELECT ${issueColumns},i.number
        FROM visible i JOIN projects p ON p.id=i.project_id
        JOIN LATERAL (SELECT v.archived_at FROM visible v WHERE v.id=requested.parent_id LIMIT 1) own ON true
        WHERE i.parent_id=requested.parent_id AND (own.archived_at IS NOT NULL OR i.archived_at IS NULL)`,
      values,ctes:[cte],
    },this.related(pages,'graphql.issue.children'),{keys:[{column:'number'},{column:'projectId'}],id:{column:'id'}},
    ['integer','uuid','uuid']);
  }

  private async readLinks(pages:readonly RelatedPage[]) {
    const {cte,values} = await this.readable();
    return queryRelatedPages<IssueLink>(this.db,{
      sql:`SELECT link.id,
        CASE WHEN link.source_id=own.id THEN lt.outward_key ELSE lt.inward_key END AS type,
        CASE WHEN link.source_id=own.id THEN lt.outward ELSE lt.inward END AS label,
        jsonb_build_object('id',i.id,'projectId',i.project_id,'key',p.key || '-' || i.number,'title',i.title) AS issue
      FROM visible own
      JOIN issue_links link ON link.source_id=own.id OR link.target_id=own.id
      JOIN issue_link_types lt ON lt.outward_key=link.kind
      JOIN LATERAL (SELECT * FROM visible v WHERE v.id=CASE WHEN link.source_id=own.id THEN link.target_id ELSE link.source_id END
        AND (own.archived_at IS NOT NULL OR v.archived_at IS NULL) LIMIT 1) i ON true
      JOIN projects p ON p.id=i.project_id
      WHERE own.id=requested.parent_id`,values,ctes:[cte],
    },this.related(pages,'graphql.issue.links'),{keys:[{column:'type'}],id:{column:'id'}},['text','uuid']);
  }

  private async readComments(pages:readonly RelatedPage[]):Promise<Page<GraphComment>[]> {
    const {cte,values} = await this.readable();
    const issueIds = '$' + (values.length+1) + '::uuid[]';
    const person = '$' + (values.length+2);
    const audience = commentAudienceCte(person,`SELECT DISTINCT v.project_id
      FROM unnest(${issueIds}) requested_issue(id)
      JOIN LATERAL (SELECT project_id FROM visible WHERE id=requested_issue.id LIMIT 1) v ON true`);
    const batches = await queryRelatedPages<CommentRow>(this.db,{
      sql:`SELECT ${commentColumns}
        FROM issue_comments c
        JOIN LATERAL (SELECT v.number,v.project_id FROM visible v WHERE v.id=requested.parent_id LIMIT 1) own ON true
        JOIN projects p ON p.id=own.project_id
        WHERE c.issue_id=requested.parent_id AND ${commentAudienceSql('c',commentProjectKeys('own.project_id'))}`,
      values:[...values,pages.map(({id})=>id),this.actor.id],ctes:[cte,audience],
    },this.related(pages,'graphql.issue.comments'),recent,['timestamptz','uuid']);
    return batches.map(page=>({...page,items:page.items.map(comment)}));
  }

  private async findComments(ids:readonly {issueId:string;id:string}[]) {
    const {cte,values} = await this.readable();
    const {rows} = await this.db.pool.query<CommentRow>(`
      WITH ${cte}, requested_comments AS (
        SELECT * FROM jsonb_to_recordset($${values.length+1}::jsonb) r("issueId" uuid,id uuid)
      ), ${commentAudienceCte('$'+(values.length+2),`SELECT DISTINCT v.project_id FROM requested_comments r
        JOIN LATERAL (SELECT project_id FROM visible WHERE id=r."issueId" LIMIT 1) v ON true`)}
      SELECT ${commentColumns}
      FROM requested_comments r
      JOIN issue_comments c ON c.id=r.id AND c.issue_id=r."issueId"
      JOIN LATERAL (SELECT v.number,v.project_id FROM visible v WHERE v.id=r."issueId" LIMIT 1) own ON true
      JOIN projects p ON p.id=own.project_id
      WHERE ${commentAudienceSql('c',commentProjectKeys('own.project_id'))}`,[...values,JSON.stringify(ids),this.actor.id]);
    const results = new Map(rows.map(row=>[row.issueId+'/'+row.id,comment(row)]));
    return ids.map(({issueId,id})=>results.get(issueId+'/'+id) ?? null);
  }
}
