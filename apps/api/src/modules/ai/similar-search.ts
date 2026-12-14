import {Inject,Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {AccessService,ApiError,Database,visibleIssues} from '../../core';
import {activeSearchTarget,issueSearchKey,lexicalIssueIds,relatedTerms,sqlParameters,withGuestRoster} from './search-context';
import type {AiConnection} from './settings';
import {AiTasks,aiNotFound,type AiTask} from './tasks';
import {embeddingExcerpt,rankEmbeddings,type EmbeddingDescription} from './vector-ranking';

type Candidate={id:string;key:string;title:string;description:string};
type CandidateRecord=Candidate & EmbeddingDescription;
type DraftSubject={projectId:string;title:string};
type Subject=DraftSubject & {id?:string};
const maxSuggestions=8;
const threshold=0.45;

@Injectable()
export class AiSimilarTasks {
  constructor(@Inject(AiTasks) tasks:AiTasks,@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService) {
    tasks.register('similar',(actor,input,client)=>'draft' in input
      ? this.prepareDraft(actor,input.draft,client) : this.prepare(actor,input.issueKey,client));
  }

  async prepare(actor:Actor,key:string,client:AiConnection):Promise<AiTask> {
    const subject=await activeSearchTarget(this.access,actor,key,client);
    return this.rank(actor,subject,client);
  }

  private async prepareDraft(actor:Actor,draft:DraftSubject,client:AiConnection) {
    try {
      await this.access.requireProject(actor,'issue.create',draft.projectId,client,undefined,'write');
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===404) throw aiNotFound();
      throw error;
    }
    return this.rank(actor,draft,client);
  }

  private async rank(actor:Actor,subject:Subject,client:AiConnection):Promise<AiTask> {
    const {values,bind,fragment}=sqlParameters();
    const scope=fragment(visibleIssues(this.access,actor));
    const roster=withGuestRoster(actor,bind);
    const id=subject.id ? bind(subject.id) : null;
    const other=id ? `i.id<>${id}` : 'true';
    const project=bind(subject.projectId);
    const terms=relatedTerms(bind(subject.title));
    const {rows}=await client.query<CandidateRecord>(`WITH ${[...roster,`visible AS NOT MATERIALIZED (${scope})`].join(',')},
      lexical AS MATERIALIZED (${lexicalIssueIds('visible',other,terms,actor.guest)}),
      recent AS MATERIALIZED (
        SELECT i.id FROM visible i WHERE i.project_id=${project} AND ${other}
        ORDER BY i.number DESC,i.id DESC LIMIT 8
      ),
      selected AS (SELECT id FROM lexical UNION SELECT id FROM recent${id ? ` UNION SELECT ${id}::uuid` : ''})
      SELECT i.id,${issueSearchKey} AS key,i.title,i.description,i.description_doc AS "descriptionDoc",
        i.description_plain AS "descriptionPlain"
      FROM visible i JOIN projects p ON p.id=i.project_id
      WHERE i.id=ANY(ARRAY(SELECT id FROM selected))
      ORDER BY ${id ? `(i.id=${id}) DESC,` : ''} i.id`,values);
    if (subject.id && rows[0]?.id!==subject.id) throw aiNotFound();
    const candidates=rows.map(({id,key,title,...description})=>({id,key,title,description:embeddingExcerpt(description)}));
    const base=subject.id ? candidates.shift()! : {title:subject.title,description:''};
    const context=[base,...candidates];
    return {
      access:{
        target:{projectId:subject.projectId,...(subject.id && {issueId:subject.id})},
        issueIds:candidates.map(({id})=>id),
      },
      instructions:'Rank related work items by embedding cosine similarity.',
      context,
      run:async embed=>{
        if (context.length<2) return {feature:'similar',items:[]};
        const [baseVector,...vectors]=await embed(context.map(({title,description})=>title+'\n'+description));
        const ranked=await rankEmbeddings(this.db.pool,baseVector!,vectors,candidates.map(item=>item.key),threshold,maxSuggestions);
        const items=ranked.map(({position,similarity})=>{
          const {id,key,title}=candidates[position]!;
          return {id,key,title,similarity};
        });
        return {feature:'similar',items};
      },
    };
  }
}
