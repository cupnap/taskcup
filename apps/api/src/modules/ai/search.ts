import {Controller,Get,Header,Inject,Injectable,Req} from '@nestjs/common';
import {
  aiResourceQuerySchema,aiSearchPageSchema,aiSearchQuerySchema,aiSearchSourceSchema,issueKeySchema,maxIssueKeyLength,queryGlobalSearchTerms,
  type Action,type Actor,type AiResourceQuery,type AiSearchItem,type AiSearchQuery,
} from '@taskcup/shared';
import {AccessService,ApiError,candidateIssueProjects,Database,parse,Require,visibleIssues,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {AiConfiguration,aiDisabled,type AiConnection} from './settings';
import {sourceRef,type SourceRef} from './semantic-index';
import {aiContextChanged} from './tasks';
import {
  activeSearchTarget,issueDocumentMatch,issueRecency,issueSearchKey,lexicalIssueIds,liveIssues,relatedTerms,sqlParameters,
  withGuestRoster,type SearchTarget,
} from './search-context';

type SqlParameters=ReturnType<typeof sqlParameters>;
type SearchContext={
  actor:Actor;
  text:string;
  target:SearchTarget|null;
  visibleIssueRows:string;
  relatedIssueRows:string|null;
  issueWindow?:string[];
  references?:readonly string[];
  recentIssues?:readonly string[];
  anyTerm?:boolean;
  bind:SqlParameters['bind'];
  projectScope(action:Action):string;
};
type SearchSource={
  id:string;
  // Trusted server-side integrations return SQL with UUID id, title, url, detail,
  // priority and at columns. The source must enforce its own account/ACL scope.
  build(context:SearchContext):string|undefined;
};
type SearchOrder={id:string;source:string;at:Date;priority:number};
type SearchRow=SearchOrder & Pick<AiSearchItem,'title'|'url'> & {detail:string|null};
type PageInput={cursor?:string;limit:number};
type SearchOptions={
  builtinsOnly?:boolean;
  recentIssues?:readonly string[];
  references?:ReadonlyMap<string,readonly string[]>;
  anyTerm?:boolean;
};

const sources=new Map<string,SearchSource>();
export function registerAiSearchSource(source:SearchSource) {
  if (!aiSearchSourceSchema.safeParse(source.id).success || sources.has(source.id))
    throw Error('Duplicate or invalid AI search source: '+source.id);
  sources.set(source.id,source);
}

function searchIssueKeys(keyPrefix:string,bind:SqlParameters['bind']) {
  const [project,number]=keyPrefix.split('-');
  const projects=(predicate:string)=>`i.project_id IN (SELECT id FROM projects WHERE ${predicate})`;
  return number
    ? `${projects('key='+bind(project))} AND starts_with(i.number::text,${bind(number)})`
    : projects(`starts_with(key,${bind(project)})`);
}

function searchTerms(parameter:string,anyTerm?:boolean) {
  return anyTerm ? relatedTerms(parameter) : `plainto_tsquery('pg_catalog.russian',${parameter})`;
}

function textMatch(document:string,parameter:string,anyTerm?:boolean) {
  return `${document} @@ ${searchTerms(parameter,anyTerm)}`;
}

function joinSourceIssue(context:SearchContext,reference:string) {
  if (context.relatedIssueRows) return `JOIN ${context.relatedIssueRows} i ON i.id=${reference}`;
  // Start from the source match. In a freshly loaded database the visibility
  // filter can underestimate issues and otherwise make them the outer scan.
  return `JOIN LATERAL (SELECT i.id,i.project_id,i.created_at FROM ${context.visibleIssueRows} i
    WHERE i.id=${reference} OFFSET 0) i ON true`;
}

function issueSearchMatch(text:string,bind:SqlParameters['bind'],guest?:boolean,anyTerm?:boolean) {
  const {keyPrefix,words}=queryGlobalSearchTerms(text);
  const matches:string[]=[];
  if (keyPrefix) matches.push('('+searchIssueKeys(keyPrefix,bind)+')');
  if (words) {
    const param=bind(words);
    matches.push(issueDocumentMatch(searchTerms(param,anyTerm),guest),
      `i.query_title_document @@ query_title_prefix(${param})`);
  }
  return '('+matches.join(' OR ')+')';
}

registerAiSearchSource({
  id:'issue',
  build({actor,text,target,bind,visibleIssueRows,issueWindow,references,recentIssues,anyTerm}) {
    if (target) return;
    const exact=issueKeySchema.safeParse(text);
    const priority=exact.success ? `CASE WHEN ${issueSearchKey}=${bind(exact.data)} THEN 0 ELSE 1 END` : '1';
    // Resolve the visible matches before the page sort so a sparse query uses the text indexes.
    const ids=references??recentIssues??issueWindow;
    const match=ids ? `i.id=ANY(${bind(ids)}::uuid[])` : issueSearchMatch(text,bind,actor.guest,anyTerm);
    return `WITH ai_matching_issues AS MATERIALIZED (
      SELECT i.id,i.project_id,i.number,i.title,i.created_at FROM ${visibleIssueRows} i
      WHERE ${match}
    ) SELECT i.id,i.title,'/browse/'||${issueSearchKey} AS url,${issueSearchKey} AS detail,
      ${priority} AS priority,i.created_at AS at
      FROM ai_matching_issues i JOIN projects p ON p.id=i.project_id`;
  },
});

registerAiSearchSource({
  id:'resource',
  build(context) {
    const {text,target,bind,references,recentIssues,anyTerm}=context;
    const object="r.data->'object'";
    const title=object+"->>'title'";
    const summary=object+"->>'summary'";
    const url=object+"->>'url'";
    const match=references ? `r.id=ANY(${bind(references)}::uuid[])` : target || recentIssues ? 'true' : textMatch(
      `to_tsvector('pg_catalog.russian',coalesce(${title},'')||' '||coalesce(${summary},''))`,bind(text),anyTerm,
    );
    return `SELECT r.id,${title} AS title,${url} AS url,r.data #>> '{application,name}' AS detail,
      ${target?`CASE WHEN i.id=${bind(target.id)} THEN 0 ELSE 1 END`:'1'} AS priority,i.created_at AS at
      FROM issue_remote_links r ${joinSourceIssue(context,'r.issue_id')}
      WHERE ${match} AND ${title} IS NOT NULL AND ${url} ~* '^https?://'`;
  },
});

registerAiSearchSource({
  id:'git',
  build(context) {
    const {text,target,bind,projectScope,references,recentIssues,anyTerm}=context;
    const permitted=projectScope('vcs.view');
    const match=references ? `v.id=ANY(${bind(references)}::uuid[])` : target || recentIssues ? 'true' :
      textMatch("to_tsvector('pg_catalog.russian',v.title)",bind(text),anyTerm);
    const direct=target?`bool_or(i.id=${bind(target.id)})`:'false';
    return `WITH vcs_projects AS MATERIALIZED (${permitted})
      SELECT v.id,left(v.title,512) AS title,v.url,r.path AS detail,CASE WHEN ${direct} THEN 0 ELSE 1 END AS priority,
        coalesce(v.happened_at,v.observed_at) AS at
      FROM vcs_items v JOIN vcs_repositories r ON r.id=v.repository_id
      JOIN vcs_issue_links l ON l.item_id=v.id AND l.kind=v.kind
      ${joinSourceIssue(context,'l.issue_id')}
      JOIN vcs_repository_projects m ON m.repository_id=r.id AND m.project_id=l.matched_project_id
      WHERE NOT v.deleted AND v.url ~* '^https?://' AND ${match}
        AND i.project_id IN (SELECT id FROM vcs_projects)
        AND l.matched_project_id IN (SELECT id FROM vcs_projects)
      GROUP BY v.id,r.id`;
  },
});

function safeUrl(source:string,url:string) {
  if (source==='issue') return url.startsWith('/browse/') ? url : null;
  try {
    const destination=new URL(url);
    return ['https:','http:'].includes(destination.protocol) && !destination.username && !destination.password ?
      destination.href : null;
  } catch {
    return null;
  }
}

const builtinSources=new Set(['issue','git','resource']);
const byRelevance={keys:[
  {column:'priority'},{column:'at',direction:'desc',nulls:'last'},{column:'source'},
],id:{column:'id'}} as const;

@Injectable()
export class AiSearch {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(AiConfiguration) private readonly settings:AiConfiguration,
  ) {}

  global(actor:Actor,query:AiSearchQuery) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (!this.settings.allows(await this.settings.config(client),'search')) throw aiDisabled();
      return this.find(actor,query.text,query,query.source,null,client);
    });
  }

  resources(actor:Actor,query:AiResourceQuery) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (!this.settings.allows(await this.settings.config(client),'relatedResources')) throw aiDisabled();
      const target=await activeSearchTarget(this.access,actor,query.issueKey,client);
      return this.find(actor,target.title,query,undefined,target,client);
    });
  }

  async context(actor:Actor,text:string,client:AiConnection) {
    const phrase=Array.from(text.trim()).slice(0,Math.floor(maxIssueKeyLength/2)).join('');
    if (!phrase) return [];
    const explicit=[...new Set((text.match(/\b[A-Za-z][A-Za-z0-9_]{1,254}-[1-9]\d{0,9}\b/gu)??[])
      .map(key=>issueKeySchema.safeParse(key)).flatMap(key=>key.success?[key.data]:[]))].slice(0,3);
    const found=new Map<string,AiSearchItem>();
    for (const key of explicit) {
      try {
        const target=await activeSearchTarget(this.access,actor,key,client);
        const {items}=await this.find(actor,'',{limit:4},undefined,null,client,{builtinsOnly:true,recentIssues:[target.id]});
        for (const item of items) found.set(sourceRef(item),item);
      } catch (error) {
        if (!(error instanceof ApiError) || error.getStatus()!==404) throw error;
      }
    }
    const precise=await this.find(actor,phrase,{limit:8},undefined,null,client,{builtinsOnly:true});
    const matches=precise.items.length || issueKeySchema.safeParse(phrase).success ? precise :
      await this.find(actor,phrase,{limit:8},undefined,null,client,{builtinsOnly:true,anyTerm:true});
    for (const item of matches.items) found.set(sourceRef(item),item);
    return [...found.values()].slice(0,8);
  }

  async verifyContext(actor:Actor,refs:readonly SourceRef[],client:AiConnection) {
    const items=await this.resolveContext(actor,refs,client);
    const visible=new Set(items.map(sourceRef));
    if (refs.some(ref=>!visible.has(sourceRef(ref)))) throw aiContextChanged();
  }

  async resolveContext(actor:Actor,refs:readonly SourceRef[],client:AiConnection) {
    if (!refs.length) return [];
    const grouped=new Map<string,Set<string>>();
    for (const {source,id} of refs) {
      if (!builtinSources.has(source)) continue;
      const group=grouped.get(source)??new Set<string>();
      group.add(id);
      grouped.set(source,group);
    }
    if (!grouped.size) return [];
    const references=new Map([...grouped].map(([source,ids])=>[source,[...ids]]));
    return (await this.find(actor,'',{limit:refs.length},undefined,null,client,{builtinsOnly:true,references})).items;
  }

  async candidates(actor:Actor,text:string,source:string|undefined,client:AiConnection) {
    if (source && !builtinSources.has(source)) throw new ApiError(400,'INVALID_INPUT','Unknown search source');
    const matched=await this.find(actor,text,{limit:20},source,null,client,{builtinsOnly:true});
    const items=new Map(matched.items.map(item=>[sourceRef(item),item]));
    // A recent fallback allows semantic matches with no lexical overlap.
    // Limit it before joining source tables or reading the issue descriptions.
    const recentIssues=await this.recentIssueIds(actor,client);
    if (recentIssues.length) {
      const sources=source?[source]:[...builtinSources];
      for (const name of sources) {
        const page=await this.find(actor,'',{limit:6},name,null,client,{recentIssues});
        for (const item of page.items) items.set(sourceRef(item),item);
      }
    }
    return [...items.values()];
  }

  private async recentIssueIds(actor:Actor,client:AiConnection) {
    const {bind,fragment,values}=sqlParameters();
    const projects=candidateIssueProjects(this.access,actor);
    const allowed=projects ? fragment(projects) : null;
    const scope=fragment(visibleIssues(this.access,actor));
    const head=allowed ? `SELECT candidate.id FROM (${allowed}) p CROSS JOIN LATERAL (
      SELECT i.id FROM issues i WHERE i.project_id=p.id AND ${liveIssues} ORDER BY i.number DESC LIMIT 16 OFFSET 0
    ) candidate LIMIT 256` :
      `SELECT i.id FROM issues i WHERE ${liveIssues} ORDER BY ${issueRecency} LIMIT 256`;
    const {rows}=await client.query<{id:string}>(`WITH head AS MATERIALIZED (${head})
      SELECT i.id FROM (${scope}) i WHERE i.id=ANY(ARRAY(SELECT id FROM head))
      ORDER BY ${issueRecency} LIMIT ${bind(24)}`,values);
    return rows.map(({id})=>id);
  }

  private async recentWindow(actor:Actor,text:string,page:PageInput,cursorContext:string,client:AiConnection,anyTerm?:boolean) {
    // Read ordered IDs without opening the large text field or the ACL joins.
    // Reuse the signed result cursor so the window starts after the same key.
    const pageIds=(limit:number,cursor?:string)=>queryPage<SearchOrder>(this.db,{
      sql:`SELECT i.id,i.created_at AS at,'issue'::text AS source,1 AS priority FROM issues i WHERE ${liveIssues}`,
      cursorContext,constantSortColumns:['priority','source'],
    },{cursor,limit},byRelevance,client);
    const headSize=Math.max(128,page.limit*4);
    const head=await pageIds(headSize,page.cursor);
    if (!head.items.length) return [];
    const first=await this.matchIssueIds(actor,text,head.items.map(({id})=>id),page.limit+1,client,anyTerm);
    if (first.ids.length>page.limit || !head.nextCursor) return first.ids;

    // Look farther back only when most of the ordered window is visible.
    // The second page starts after the first window, so their IDs never overlap.
    if (first.visibleCount<head.items.length/2) return this.matchSmallScope(actor,text,client,anyTerm);
    const tail=await pageIds(2048-headSize,head.nextCursor);
    if (!tail.items.length) return first.ids;
    const more=await this.matchIssueIds(actor,text,tail.items.map(({id})=>id),page.limit+1-first.ids.length,client,anyTerm);
    const ids=[...first.ids,...more.ids];
    if (ids.length>page.limit || !tail.nextCursor) return ids;
  }

  private async matchSmallScope(actor:Actor,text:string,client:AiConnection,anyTerm?:boolean) {
    const projects=candidateIssueProjects(this.access,actor);
    if (!projects) return;
    // Cap the project scan before opening search documents. Older visible projects can still be large.
    const maxCandidates=512;
    const limit='$'+(projects.values.length+1);
    const {rows}=await client.query<{id:string}>(`WITH allowed AS MATERIALIZED (${projects.sql})
      SELECT candidate.id FROM allowed p CROSS JOIN LATERAL (
        SELECT i.id FROM issues i WHERE i.project_id=p.id AND ${liveIssues} LIMIT ${limit}
      ) candidate LIMIT ${limit}`,[...projects.values,maxCandidates+1]);
    if (rows.length>maxCandidates) return;
    if (!rows.length) return [];
    return (await this.matchIssueIds(actor,text,rows.map(({id})=>id),rows.length,client,anyTerm)).ids;
  }

  private async matchIssueIds(actor:Actor,text:string,issueIds:string[],limit:number,client:AiConnection,anyTerm?:boolean) {
    const {bind,fragment,values}=sqlParameters();
    const scope=fragment(visibleIssues(this.access,actor));
    const roster=withGuestRoster(actor,bind);
    const ids=bind(issueIds);
    const guestColumns=actor.guest?',i.title,i.description,i.description_doc,i.unchecked_mentions':'';
    const {rows:[row]}=await client.query<{ids:string[];visibleCount:number}>(`WITH ${[...roster,`recent AS MATERIALIZED (
      SELECT i.id,i.project_id,i.number,i.created_at,i.query_document,i.query_title_document${guestColumns}
      FROM (${scope}) i WHERE i.id=ANY(${ids}::uuid[])
    )`].join(',')}
      SELECT ARRAY(SELECT i.id FROM recent i WHERE ${issueSearchMatch(text,bind,actor.guest,anyTerm)}
        ORDER BY ${issueRecency} LIMIT ${bind(limit)}) AS ids,
        (SELECT count(*)::int FROM recent) AS "visibleCount"`,values);
    return row!;
  }

  private async find(actor:Actor,text:string,page:PageInput,sourceName:string|undefined,
    target:SearchTarget|null,client:AiConnection,options:SearchOptions={}) {
    const available=[...sources.values()];
    const selected=available.filter(({id})=>(!sourceName || id===sourceName) &&
      (!options.builtinsOnly || builtinSources.has(id)) && (!options.references || options.references.has(id)));
    if (!selected.length) throw new ApiError(400,'INVALID_INPUT','Unknown search source');
    const cursorContext=JSON.stringify(['ai.search',actor.id,sourceName??null,target?.id??null,text]);
    const issues=selected.some(source=>source.id==='issue');
    const exactIssue=issues && issueKeySchema.safeParse(text).success;
    const issueWindow=!target && issues && !exactIssue && !options.references && !options.recentIssues
      ? await this.recentWindow(actor,text,page,cursorContext,client,options.anyTerm) : undefined;
    const params=sqlParameters();
    const {bind,fragment,values}=params;
    const scope=fragment(visibleIssues(this.access,actor));
    const visibleIssueRows='ai_visible_issues';
    const relatedIssueRows=target || options.recentIssues?'ai_related_issues':null;
    const sections=[`${visibleIssueRows} AS NOT MATERIALIZED (${scope})`,...withGuestRoster(actor,bind)];
    if (target) {
      const subject=bind(target.id);
      const terms=relatedTerms(bind(target.title));
      sections.push(`ai_related_ids AS MATERIALIZED (${lexicalIssueIds(visibleIssueRows,`i.id<>${subject}`,terms,actor.guest)}),
        ai_related_issues AS MATERIALIZED (
          SELECT i.id,i.project_id,i.created_at FROM ${visibleIssueRows} i
          WHERE i.id=ANY(ARRAY(SELECT id FROM ai_related_ids UNION ALL SELECT ${subject}::uuid))
        )`);
    } else if (options.recentIssues) {
      sections.push(`ai_related_issues AS MATERIALIZED (
        SELECT i.id,i.project_id,i.created_at FROM ${visibleIssueRows} i
        WHERE i.id=ANY(${bind(options.recentIssues)}::uuid[])
      )`);
    }
    const context:SearchContext={actor,text,target,visibleIssueRows,relatedIssueRows,issueWindow,bind,
      recentIssues:options.recentIssues,anyTerm:options.anyTerm,
      projectScope:action=>fragment(this.access.accessibleProjects(actor,action,'read'))};
    const parts=selected.flatMap(source=>{
      const parameterCount=values.length;
      const sql=source.build({...context,references:options.references?.get(source.id)});
      if (sql) return [`SELECT found.*, ${bind(source.id)}::text AS source FROM (${sql}) found`];
      values.length=parameterCount;
      return [];
    });
    const constantSortColumns=sourceName ? ['source'] : [];
    if (!target && !exactIssue && selected.every(({id})=>builtinSources.has(id))) constantSortColumns.push('priority');
    const result=await queryPage<SearchRow>(this.db,{
      with:'WITH '+sections.join(',')+' ',
      sql:parts.join(' UNION ALL ') || `SELECT NULL::uuid AS id,NULL::text AS title,NULL::text AS url,
        NULL::text AS detail,NULL::int AS priority,NULL::timestamptz AS at,NULL::text AS source WHERE false`,
      values,constantSortColumns,
      cursorContext,
    },page,byRelevance,client);
    return {...result,items:result.items.flatMap(({id,source,title,url,detail})=>{
      const link=safeUrl(source,url);
      return link ? [{id,source,title,url:link,...(detail && {detail})}] : [];
    })};
  }
}

@Controller('ai')
@Require('ai.use')
export class AiSearchController {
  constructor(@Inject(AiSearch) private readonly search:AiSearch) {}

  @Get('search')
  @Header('Cache-Control','no-store')
  @ApiAdditionalResponse(400,409)
  @ApiResponse(aiSearchPageSchema)
  global(@Req() req:ActorRequest,@ApiQuery(aiSearchQuerySchema) query:unknown) {
    return this.search.global(req.actor,parse(aiSearchQuerySchema,query));
  }

  @Get('resources')
  @Header('Cache-Control','no-store')
  @ApiAdditionalResponse(400,404,409)
  @ApiResponse(aiSearchPageSchema)
  resources(@Req() req:ActorRequest,@ApiQuery(aiResourceQuerySchema) query:unknown) {
    return this.search.resources(req.actor,parse(aiResourceQuerySchema,query));
  }
}
