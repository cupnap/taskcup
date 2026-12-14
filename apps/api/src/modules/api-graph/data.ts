import {Inject, Injectable} from '@nestjs/common';
import {
  defaultIssueLinkLabels, idSchema, issueKeySchema, pageSchema, projectKeySchema,
  type Actor, type Page, type VcsDevelopmentItem, type VcsDevelopmentKind,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse} from '../../core';
import {Projects} from '../projects';
import {QueryService} from '../query';
import {IssueDevelopment} from '../vcs';
import {GraphReads, type GraphComment, type GraphProject, type GraphTeam, type IssueHead, type PageInput} from './reads';
import {GraphBatch} from './batch';

type Lookup = {id?:string|null;key?:string|null};
type Fields = Record<string,unknown>;
type PageParameters = {first?:number|null;after?:string|null};
const developmentKinds = {BRANCH:'branch', COMMIT:'commit', PULL_REQUEST:'request'} as const;
type DevelopmentKind = keyof typeof developmentKinds;
const kindNames:Record<VcsDevelopmentKind,DevelopmentKind>={branch:'BRANCH',commit:'COMMIT',request:'PULL_REQUEST'};
type RelationshipKind = 'PROJECT'|'ISSUE'|'TEAM'|'PARENT'|'CHILD'|'LINK'|'COMMENT'|DevelopmentKind;
type NodeArgs = {id:string};
type ConnectionArgs = PageParameters & {kind:DevelopmentKind};
type RelationshipArgs = NodeArgs & PageParameters & {kind:RelationshipKind};

export const graphUuid=(value:string)=>parse(idSchema,value).toLowerCase();
const ari=(kind:string,id:string)=>'ari:taskcup:'+kind+'/'+id;
const empty = {items:[],nextCursor:null} satisfies Page<never>;
const single=<T>(item:T|null):Page<T>=>item ? {items:[item],nextCursor:null} : empty;
const asPage = ({first,after}:PageParameters):PageInput=>parse(pageSchema,{limit:first ?? 20,cursor:after ?? undefined});

export function lookupId({id,key}:Lookup,kind:'issue'|'project') {
  if ((id!=null)===(key!=null))
    throw new ApiError(400,'INVALID_INPUT','Specify one ID or key');
  return id!=null ? {id:graphUuid(id)} : {key:parse(kind==='issue' ? issueKeySchema : projectKeySchema,key)};
}

export function graphAri(value:string) {
  const parsed=/^ari:taskcup:(issue|project|team|comment|branch|commit|request)\/([^/]+)(?:\/([^/]+))?$/.exec(value);
  if (parsed) {
    const [,kind,id,child]=parsed;
    const root=kind==='project' || kind==='issue' || kind==='team';
    if (root && child===undefined) return {kind,id:graphUuid(id!)};
    if (!root && child!==undefined) return {kind,id:graphUuid(id!),child:graphUuid(child)};
  }
  throw new ApiError(400,'INVALID_INPUT','Invalid Taskcup resource identifier');
}
type GraphAri=ReturnType<typeof graphAri>;

function connection<T>(page:Page<T>, map:(node:T)=>Fields) {
  return {nodes:page.items.map(map),pageInfo:{endCursor:page.nextCursor,hasNextPage:page.nextCursor!==null}};
}

class GraphReader {
  private readonly reads:GraphReads;
  private readonly searches = new GraphBatch(async (queries:readonly {q:string;page:PageInput}[])=>{
    await this.requireSearch();
    return Promise.all(queries.map(({q,page})=>this.queries.rows(this.actor,{...page,q},this.signal)));
  });
  private readonly projectPages = new GraphBatch((pages:readonly PageInput[])=>
    this.projectService.graphPages(this.actor,pages),
  );
  private readonly developmentPages = Object.fromEntries(Object.entries(developmentKinds).map(([name,kind])=>[
    name,new GraphBatch(async (pages:readonly {id:string;page:PageInput}[])=>this.development.graphPages(
      this.actor,kind,pages.map(({id,page})=>({...page,parentId:id,cursorContext:'graphql.development/'+kind+'/'+id})),
      this.reads.issueScope(false),
    )),
  ]));
  private readonly developmentNodes = new GraphBatch(async (targets:readonly {issueId:string;id:string;kind:VcsDevelopmentKind}[])=>
    this.development.graphItems(this.actor,targets,this.reads.issueScope(false)),
  );
  private canSearch?:Promise<boolean>;

  constructor(
    private readonly actor:Actor,
    private readonly signal:AbortSignal,
    db:Database,
    private readonly access:AccessService,
    private readonly projectService:Projects,
    private readonly queries:QueryService,
    private readonly development:IssueDevelopment,
  ) {
    this.reads = new GraphReads(db,access,actor);
  }

  private async requireSearch() {
    this.canSearch ??= this.access.can(this.actor,'query.search');
    if (!await this.canSearch) throw new ApiError(403,'FORBIDDEN','Permission denied');
  }

  private async teamIssues(id:string,page:PageInput) {
    await this.requireSearch();
    return this.reads.teamIssues.load({id,page});
  }

  root() {
    return {
      project:async (selector:Lookup)=>{
        const project=await this.reads.projects.load(lookupId(selector,'project'));
        return project && this.project(project);
      },
      projects:async (page:PageParameters)=>
        connection(await this.projectPages.load(asPage(page)),project=>this.project(project)),
      issue:async (selector:Lookup)=>{
        const issue=await this.reads.issues.load(lookupId(selector,'issue'));
        return issue && this.issue(issue);
      },
      team:async ({id}:NodeArgs)=>{
        const team=await this.reads.teams.load(graphUuid(id));
        return team && this.team(team);
      },
      issues:async ({q,...page}:PageParameters & {q?:string|null})=>
        connection(await this.searches.load({q:q ?? '',page:asPage(page)}),issue=>this.issue(issue)),
      workGraph:()=>({
        node:({id}:NodeArgs)=>this.graphNode(graphAri(id)),
        relationships:({id,kind,...page}:RelationshipArgs)=>this.relationships(graphAri(id),kind,asPage(page)),
      }),
    };
  }

  private project(project:GraphProject):Fields {
    return {...project,
      issues:async (page:PageParameters)=>connection(
        await this.reads.projectIssues.load({id:project.id,page:asPage(page)}),issue=>this.issue(issue),
      ),
    };
  }

  private team({id,name,description}:GraphTeam):Fields {
    return {id,name,description,
      issues:async (page:PageParameters)=>connection(
        await this.teamIssues(id,asPage(page)),issue=>this.issue(issue),
      ),
    };
  }

  private issue(issue:IssueHead):Fields {
    const {id,key,title,projectId} = issue;
    return {id,key,title,
      description:()=>this.reads.descriptions.load(id),
      status:()=>this.reads.statuses.load(id),
      project:async ()=>{
        const project=await this.reads.projects.load({id:projectId});
        return project && this.project(project);
      },
      team:async ()=>{
        const team=await this.reads.issueTeams.load(id);
        return team && this.team(team);
      },
      parent:async ()=>{
        const parent=await this.reads.parents.load(id);
        return parent && this.issue(parent);
      },
      children:async (page:PageParameters)=>connection(
        await this.reads.children.load({id,page:asPage(page)}),child=>this.issue(child),
      ),
      links:async (page:PageParameters)=>connection(await this.reads.links.load({id,page:asPage(page)}),link=>({
        id:link.id,type:link.type,label:link.label ?? defaultIssueLinkLabels[link.type] ?? link.type,issue:this.issue(link.issue),
      })),
      comments:async (page:PageParameters)=>connection(
        await this.reads.comments.load({id,page:asPage(page)}),comment=>({...comment}),
      ),
      development:async ({kind,...page}:ConnectionArgs)=>{
        const development=await this.developmentPages[kind]!.load({id,page:asPage(page)});
        return development && connection(development,item=>this.developmentItem(item));
      },
    };
  }

  private projectNode(project:GraphProject):Fields {
    return {id:ari('project',project.id),kind:'PROJECT',title:project.name,project:this.project(project)};
  }

  private issueNode(issue:IssueHead):Fields {
    return {id:ari('issue',issue.id),kind:'ISSUE',title:issue.title,issue:this.issue(issue)};
  }

  private teamNode(team:GraphTeam):Fields {
    return {id:ari('team',team.id),kind:'TEAM',title:team.name,team:this.team(team)};
  }

  private commentNode(comment:GraphComment):Fields {
    return {id:ari('comment',comment.issueId+'/'+comment.id),kind:'COMMENT',
      title:comment.body.slice(0,160),comment};
  }

  private developmentItem(item:VcsDevelopmentItem) {
    const title=item.kind==='branch' ? item.name : item.kind==='commit' ? item.message : item.title;
    return {id:item.id,kind:kindNames[item.kind],title,url:item.url,repository:item.repository};
  }

  private developmentNode(issue:IssueHead,item:VcsDevelopmentItem):Fields {
    const data=this.developmentItem(item);
    return {id:ari(item.kind,issue.id+'/'+item.id),kind:data.kind,title:data.title,development:data};
  }

  private async graphNode({id,kind,child}:GraphAri) {
    if (kind==='project') {
      const project=await this.reads.projects.load({id});
      return project && this.projectNode(project);
    }
    if (kind==='team') {
      const team=await this.reads.teams.load(id);
      return team && this.teamNode(team);
    }
    const issue=await this.reads.issues.load({id});
    if (!issue) return null;
    if (kind==='issue') return this.issueNode(issue);
    if (kind==='comment') {
      const comment=await this.reads.commentNodes.load({issueId:id,id:child!});
      return comment && this.commentNode(comment);
    }
    const item=await this.developmentNodes.load({issueId:id,kind:kind as VcsDevelopmentKind,id:child!});
    return item && this.developmentNode(issue,item);
  }

  private async relationships(resource:GraphAri,relation:RelationshipKind,page:PageInput) {
    const {id,kind}=resource;
    const withRelation=(target:Fields)=>({kind:relation,target});
    if (kind==='project') {
      const project=await this.reads.projects.load({id});
      if (!project) return null;
      const related=relation==='ISSUE' ? await this.reads.projectIssues.load({id,page}) : empty;
      return connection(related,issue=>withRelation(this.issueNode(issue)));
    }
    if (kind==='team') {
      if (!await this.reads.teams.load(id)) return null;
      const related=relation==='ISSUE' ? await this.teamIssues(id,page) : empty;
      return connection(related,issue=>withRelation(this.issueNode(issue)));
    }
    if (kind!=='issue') {
      // A comment or development item can only traverse its already visible issue.
      const node=await this.graphNode(resource);
      if (!node) return null;
      const issue=relation==='ISSUE' ? await this.reads.issues.load({id}) : null;
      return connection(single(issue),item=>withRelation(this.issueNode(item)));
    }
    const issue=await this.reads.issues.load({id});
    if (!issue) return null;
    switch (relation) {
      case 'PROJECT':
        return connection(single(await this.reads.projects.load({id:issue.projectId})),project=>withRelation(this.projectNode(project)));
      case 'TEAM':
        return connection(single(await this.reads.issueTeams.load(issue.id)),team=>withRelation(this.teamNode(team)));
      case 'PARENT':
        return connection(single(await this.reads.parents.load(issue.id)),parent=>withRelation(this.issueNode(parent)));
      case 'CHILD':
        return connection(await this.reads.children.load({id:issue.id,page}),child=>withRelation(this.issueNode(child)));
      case 'LINK':
        return connection(await this.reads.links.load({id:issue.id,page}),link=>({
          ...withRelation(this.issueNode(link.issue)),
          label:link.label===defaultIssueLinkLabels[link.type] ? link.type : link.label ?? link.type,
        }));
      case 'COMMENT':
        return connection(await this.reads.comments.load({id:issue.id,page}),comment=>withRelation(this.commentNode(comment)));
      case 'BRANCH':
      case 'COMMIT':
      case 'PULL_REQUEST':
        return connection(
          await this.developmentPages[relation]!.load({id:issue.id,page}) ?? empty,
          item=>withRelation(this.developmentNode(issue,item)),
        );
      case 'ISSUE':
        return connection(empty,()=>({}));
    }
  }
}

@Injectable()
export class GraphData {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(Projects) private readonly projects:Projects,
    @Inject(QueryService) private readonly queries:QueryService,
    @Inject(IssueDevelopment) private readonly development:IssueDevelopment,
  ) {}
  root(actor:Actor,signal:AbortSignal) {
    return new GraphReader(actor,signal,this.db,this.access,this.projects,this.queries,this.development).root();
  }
}
