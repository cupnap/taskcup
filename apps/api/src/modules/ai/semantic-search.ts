import {Inject,Injectable} from '@nestjs/common';
import type {Actor,AiJobInput,AiSearchItem} from '@taskcup/shared';
import {AccessService,Database,visibleIssues} from '../../core';
import {AiProviderFailure} from './provider';
import {AiSearch} from './search';
import {sqlParameters} from './search-context';
import {cachedSeeds,hashText,modelKey,nearestEmbeddings,readEmbeddings,sourceRef,storeEmbeddings,
  type CachedEmbedding,type SourceRef} from './semantic-index';
import type {AiConnection,AiProviderSettings} from './settings';
import {AiTasks,type AiTask} from './tasks';
import {embeddingExcerpt,rankEmbeddings,type EmbeddingDescription} from './vector-ranking';

type Input=Extract<AiJobInput,{feature:'semanticSearch'}>;
type Document={hit:AiSearchItem;text:string;fingerprint:string};
type Embed=(input:string[])=>Promise<number[][]>;
const maxResults=20;

@Injectable()
export class AiSemanticTasks {
  constructor(
    @Inject(AiTasks) tasks:AiTasks,
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(AiSearch) private readonly search:AiSearch,
  ) {
    tasks.register('semanticSearch',(actor,input,client)=>this.prepare(actor,input,client),
      (actor,_input,context,client)=>this.search.verifyContext(actor,context.sourceRefs??[],client));
  }

  async prepare(actor:Actor,input:Input,client:AiConnection):Promise<AiTask> {
    const candidates=await this.search.candidates(actor,input.text,input.source,client);
    const hits=candidates.length ? candidates :
      await this.search.resolveContext(actor,await cachedSeeds(client,input.source),client);
    const documents=await this.documents(actor,hits,client);
    const sourceRefs=hits.map(({id,source})=>({id,source}));
    return {
      access:{target:null,sourceRefs},
      instructions:'Rank indexed Taskcup sources by cosine similarity.',
      context:null,
      run:async (embed,signal,settings)=>{
        if (!documents.length) return {feature:'semanticSearch',items:[]};
        const items=await this.rank(actor,input,documents,embed,settings,signal);
        const already=new Set(sourceRefs.map(sourceRef));
        for (const {id,source} of items) if (!already.has(sourceRef({id,source}))) sourceRefs.push({id,source});
        return {feature:'semanticSearch',items};
      },
    };
  }

  private async rank(actor:Actor,input:Input,documents:Document[],embed:Embed,settings:AiProviderSettings,signal:AbortSignal) {
    const model=modelKey(settings);
    const {pool}=this.db;
    const cached=await readEmbeddings(pool,model,documents.map(item=>item.hit));
    const missing=documents.filter(({hit,fingerprint})=>cached.get(sourceRef(hit))?.fingerprint!==fingerprint);
    const [first,...vectors]=await embed([input.text,...missing.map(({text})=>text)]);
    const query=first!;
    const incompatible=documents.filter(({hit,fingerprint})=>{
      const previous=cached.get(sourceRef(hit));
      return previous?.fingerprint===fingerprint && previous.vector.length!==query.length;
    });
    const refreshed=incompatible.length ? await embed(incompatible.map(({text})=>text)) : [];
    if (refreshed.some(vector=>vector.length!==query.length)) throw new AiProviderFailure(false,true);
    signal.throwIfAborted();
    const updated=[...vectors,...refreshed];
    const learned=[...missing,...incompatible].map(({hit:{id,source},fingerprint},index)=>({id,source,fingerprint,vector:updated[index]!}));
    for (const vector of learned) cached.set(sourceRef(vector),vector);
    const scored=documents.flatMap(({hit})=>{
      const vector=cached.get(sourceRef(hit))?.vector;
      return vector?.length===query.length ? [{hit,vector}] : [];
    });
    const older=await this.olderDocuments(actor,model,query,input.source,documents.map(item=>item.hit));
    scored.push(...older);
    signal.throwIfAborted();
    await storeEmbeddings(pool,model,learned);
    const ranks=await rankEmbeddings(pool,query,scored.map(item=>item.vector),scored.map(item=>sourceRef(item.hit)),0.45,maxResults);
    return ranks.map(({position,similarity})=>({...scored[position]!.hit,similarity}));
  }

  private async olderDocuments(actor:Actor,model:string,vector:number[],source:string|undefined,already:readonly SourceRef[]) {
    const present=new Set(already.map(sourceRef));
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const nearest=(await nearestEmbeddings(client,model,vector,source)).filter(item=>!present.has(sourceRef(item)));
      const cached=new Map<string,CachedEmbedding>(nearest.map(item=>[sourceRef(item),item]));
      const visible=await this.search.resolveContext(actor,nearest,client);
      const documents=await this.documents(actor,visible,client);
      return documents.flatMap(({hit,fingerprint})=>{
        const embedding=cached.get(sourceRef(hit));
        return embedding?.fingerprint===fingerprint ? [{hit,vector:embedding.vector}] : [];
      });
    });
  }

  private async documents(actor:Actor,candidates:readonly AiSearchItem[],client:AiConnection):Promise<Document[]> {
    const ids=(source:string)=>candidates.filter(item=>item.source===source).map(({id})=>id);
    const issues=ids('issue');
    const links=ids('resource');
    const descriptions=new Map<string,string>();
    if (issues.length) {
      const {bind,fragment,values}=sqlParameters();
      const scope=fragment(visibleIssues(this.access,actor));
      const {rows}=await client.query<EmbeddingDescription & {id:string}>(`
        SELECT i.id,i.description,i.description_doc AS "descriptionDoc",i.description_plain AS "descriptionPlain"
        FROM (${scope}) i WHERE i.id=ANY(${bind(issues)}::uuid[])`,values);
      for (const {id,...description} of rows) descriptions.set(sourceRef({source:'issue',id}),embeddingExcerpt(description));
    }
    if (links.length) {
      const {bind,fragment,values}=sqlParameters();
      const scope=fragment(visibleIssues(this.access,actor));
      const {rows}=await client.query<{id:string;summary:string}>(`
        SELECT r.id,left(r.data #>> '{object,summary}',800) AS summary FROM issue_remote_links r
        JOIN (${scope}) i ON i.id=r.issue_id WHERE r.id=ANY(${bind(links)}::uuid[])`,values);
      for (const {id,summary} of rows) descriptions.set(sourceRef({source:'resource',id}),summary);
    }
    // Keep provider input to the visible title and description. Destination URLs
    // and repository paths are display metadata and may include private parameters.
    return candidates.map(hit=>{
      const text=hit.title+'\n'+(descriptions.get(sourceRef(hit))??'');
      return {hit,text,fingerprint:hashText(text)};
    });
  }
}
