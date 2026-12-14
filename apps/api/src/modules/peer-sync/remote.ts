import {idSchema,issueLinkSchema,worklogSchema,type PeerSyncFieldMapping,type PeerSyncLinkMapping} from '@taskcup/shared';
import {z} from 'zod';
import {outboundConfig} from '../../core/outbound-policy';
import type {FoundIssue} from '../issues';
import type {FieldRevisions,RemoteFieldRevisions} from './field-versions';
import {moderationResult,type Witness} from './comment-moderation';
import {itemReceiptId,type OriginKind} from './item-origins';
import {mappedValuesSchema,taskcupMappedPatch,type MappedValue,type MappedValues} from './mapped-fields';
import type {JiraOAuth} from './jira-oauth';
import {authorFromJira,peerAuthorSchema,type PeerAuthor} from './attribution';
import {peerChangesResult} from './changes-feed';
import {adf,multipart,readDescription} from './remote-content';
import {
  creationSearch,id,idList,idObject,issueIdentity,itemSourcesSchema,jiraAttachments,jiraChangePage,jiraCommentPage,jiraFile,jiraIssue,
  jiraIssueLinks,jiraPerson,jiraTransitions,jiraWorklogPage,parseRemote,remoteAttachment,RemoteConflict,RemoteCreatePending,RemoteRejected,
  RemoteUnavailable,timestamp,taskcupAttachment,taskcupComment,taskcupIssue,taskcupPeerAttachmentSchema,taskcupPeerCommentSchema,
  taskcupPeerWorklogSchema,taskcupTransitions,type FeedCursor,type PeerAttachment,type PeerComment,type PeerIssueLink,type PeerPatch,
  type PeerWorklog,type RemoteChange,type RemoteIssue,type WorklogValues,
} from './remote-responses';
import {readFieldRevisions} from './remote-revisions';
import {PeerTransport} from './remote-transport';
import type {Config,PeerSyncStore,StoredCredential,SyncSite} from './sync-store';

export {
  itemSourcesSchema,RemoteConflict,RemoteCreatePending,RemoteRejected,RemoteUnavailable,taskcupPeerAttachmentSchema,
  taskcupPeerCommentSchema,taskcupPeerWorklogSchema,type FeedCursor,type PeerAttachment,type PeerComment,type PeerFields,
  type PeerIssueLink,type PeerPatch,type PeerWorklog,type RemoteChange,type RemoteIssue,type RemoteProject,type WorklogValues,
} from './remote-responses';

const commentProperty='taskcup.peer-sync';

export class PeerRemote {
  private constructor(private readonly transport:PeerTransport) {}

  static async connect(store:PeerSyncStore,oauth:JiraOAuth,site:SyncSite,config:Config,credential:StoredCredential|undefined,
    signal:AbortSignal,check:()=>Promise<void>) {
    return new PeerRemote(await PeerTransport.connect(store,oauth,site,config,credential,signal,check));
  }

  age(time:number) {return this.transport.age(time);}

  private issuePath(issue:string) {return (this.transport.taskcup?'/issues/':'/issue/')+encodeURIComponent(issue);}

  private issueTarget(issue:RemoteIssue) {return this.issuePath(this.transport.taskcup?issue.key:issue.id);}

  itemSource(issue:RemoteIssue,kind:OriginKind,item:{id:string;source?:string}) {
    return item.source?.toLowerCase()??(this.transport.taskcup?item.id.toLowerCase():itemReceiptId(this.transport.site.baseUrl,issue.id,kind,item.id));
  }

  async readIssue(key:string,stableId:string|null,mappings:readonly PeerSyncFieldMapping[]=[]):Promise<RemoteIssue> {
    const mapped=mappings.map(mapping=>mapping.remoteField);
    const fields=this.transport.taskcup?mapped:['summary','description','labels','duedate','priority','status','updated','security','reporter','project',...mapped];
    const query=fields.length?'?'+new URLSearchParams({fields:fields.join(',')}):'';
    const response=await this.transport.json(this.issuePath(this.transport.taskcup?key:stableId??key)+(this.transport.taskcup?'/peer-site-sync/data':'')+query);
    const observedAt=Date.now();
    if (this.transport.taskcup) {
      const remote=parseRemote(taskcupIssue,response);
      if (stableId && stableId!==remote.id) throw new RemoteUnavailable();
      return {id:remote.id,key:remote.key,updatedAt:timestamp(remote.updatedAt),observedAt,descriptionVersion:remote.descriptionVersion,
        createdAt:remote.createdAt?timestamp(remote.createdAt):undefined,
        itemVersions:remote.itemVersions,statusName:remote.statusName,reporterName:remote.reporterName,writeVersion:remote.writeVersion,
        project:remote.projectId?{id:remote.projectId,key:remote.key.split('-')[0]}:undefined,
        restricted:Boolean(remote.archived || remote.archivedAt),fields:{
          title:remote.title,description:remote.description,labels:remote.labels,dueDate:remote.dueDate,
          priority:remote.priorityId,status:remote.statusId,
          mapped:this.readMapped(remote.mapped??{},mappings),
        }};
    }
    const remote=parseRemote(jiraIssue,response);
    if (stableId && stableId!==remote.id) throw new RemoteUnavailable();
    const f=remote.fields;
    return {id:remote.id,key:remote.key,updatedAt:timestamp(f.updated),observedAt,restricted:Boolean(f.security),project:f.project??undefined,
      statusName:f.status.name,itemVersions:{comment:f.updated,attachment:f.updated,worklog:f.updated},
      assignee:mappings.some(mapping=>mapping.localField==='assigneeId')?authorFromJira(f.assignee):undefined,
      reporterName:authorFromJira(f.reporter)?.name,
      fields:{title:f.summary,description:readDescription(f.description),
        labels:f.labels.filter(label=>!/^taskcup-sync-[0-9a-f]{32}$/u.test(label)),
        dueDate:f.duedate,priority:f.priority?.id,status:f.status.id,mapped:this.readMapped(f,mappings)}};
  }

  async changedIssues(cursor:FeedCursor,projectKeys:string[]):Promise<{items:RemoteChange[];next:FeedCursor;more:boolean}> {
    if (this.transport.taskcup) {
      const query=cursor.taskcup?'?'+new URLSearchParams({cursor:cursor.taskcup}):'';
      const result=parseRemote(peerChangesResult,await this.transport.json('/peer-sync/changes'+query));
      return {items:result.items,next:{taskcup:result.cursor},more:result.more};
    }

    const window=cursor.window??Math.max(3,Math.min(10_080,Math.ceil((Date.now()-(cursor.lastPoll??Date.now()))/60_000)+2));
    const scope=projectKeys.length?(' AND project IN ('+projectKeys.map(key=>JSON.stringify(key)).join(',')+')'):'';
    const query=new URLSearchParams({jql:'updated >= -'+window+'m'+scope+' ORDER BY updated ASC, key ASC',
      fields:'updated',maxResults:'50'});
    if (this.transport.cloud && cursor.nextPageToken) query.set('nextPageToken',cursor.nextPageToken);
    if (!this.transport.cloud && cursor.startAt) query.set('startAt',String(cursor.startAt));
    const page=parseRemote(jiraChangePage,await this.transport.json((this.transport.cloud?'/search/jql':'/search')+'?'+query));
    const items=page.issues.map(issue=>({id:issue.id,key:issue.key,updatedAt:timestamp(issue.fields.updated)}));
    if (this.transport.cloud && page.nextPageToken) {
      if (page.nextPageToken===cursor.nextPageToken) throw new RemoteConflict();
      return {items,next:{nextPageToken:page.nextPageToken,window,lastPoll:cursor.lastPoll},more:true};
    }
    if (!this.transport.cloud) {
      const startAt=cursor.startAt??0;
      if (page.startAt!==startAt || page.total===undefined) throw new RemoteConflict();
      const next=startAt+items.length;
      if (next<page.total && items.length) return {items,next:{startAt:next,window,lastPoll:cursor.lastPoll},more:true};
    }
    return {items,next:{lastPoll:Date.now()},more:false};
  }

  async createIssue(binding:{id:string;createSubmittedAt:Date|null},config:NonNullable<Config['creation']>,
    issue:Pick<FoundIssue,'title'|'description'|'labels'|'dueDate'>,markSubmitted:()=>Promise<void>) {
    if (this.transport.taskcup) {
      const path='/projects/'+encodeURIComponent(config.project)+'/peer-site-sync/created-issues/'+encodeURIComponent(binding.id);
      return parseRemote(issueIdentity,await this.transport.json(path,this.transport.write('PUT',{
        title:issue.title,description:issue.description,typeId:config.type,labels:issue.labels,dueDate:issue.dueDate,
      })));
    }

    const marker='taskcup-sync-'+binding.id.replaceAll('-','');
    const search=new URLSearchParams({jql:'labels = "'+marker+'"',fields:'key',maxResults:'2'});
    const matches=parseRemote(creationSearch,await this.transport.json((this.transport.cloud?'/search/jql':'/search')+'?'+search)).issues;
    if (matches.length===1) return matches[0]!;
    if (matches.length>1) throw new RemoteRejected('Several peer issues have this synchronization request');
    if (binding.createSubmittedAt) {
      if (binding.createSubmittedAt.getTime()<Date.now()-3_600_000)
        throw new RemoteRejected('The outcome of the Jira create request requires review');
      throw new RemoteCreatePending();
    }

    await markSubmitted();
    return parseRemote(issueIdentity,await this.transport.json('/issue',this.transport.write('POST',{fields:{
      project:idSchema.safeParse(config.project).success || /^\d+$/u.test(config.project)?{id:config.project}:{key:config.project},
      issuetype:{id:config.type},summary:issue.title,
      description:this.transport.cloud?(issue.description?adf(issue.description):null):issue.description,
      labels:[...issue.labels,marker],duedate:issue.dueDate,
    }})));
  }

  async fieldRevisions(issue:RemoteIssue,fields:readonly string[],mappings:readonly PeerSyncFieldMapping[]=[],cutover?:Date|null):Promise<RemoteFieldRevisions> {
    return readFieldRevisions(this.transport,this.issueTarget(issue),fields,mappings,cutover);
  }

  async update(issue:RemoteIssue,patch:PeerPatch,mappings:readonly PeerSyncFieldMapping[]=[],revisions:FieldRevisions={},sourceId?:string) {
    if (!Object.keys(patch).length) return;
    const path=this.issueTarget(issue)+'/transitions';
    if (this.transport.taskcup) {
      if (patch.status) {
        const allowed=parseRemote(taskcupTransitions,await this.transport.json(path));
        if (!allowed.some(transition=>transition.id===patch.status)) throw new RemoteRejected('Mapped status transition is unavailable');
      }
      if (issue.writeVersion) {
        const keys=new Map(mappings.map(({localField,remoteField})=>[localField,remoteField]));
        const origins=Object.fromEntries(Object.entries(revisions).map(([field,revision])=>[keys.get(field)??field,revision]));
        const request=this.transport.write('PATCH',{
          expectedVersion:issue.writeVersion,fields:{...patch,mapped:this.remoteFieldNames(patch.mapped,mappings,value=>value)},revisions:origins,
        });
        if (sourceId) request.headers={...request.headers,'x-taskcup-sync-source':sourceId};
        await this.transport.json(this.issueTarget(issue)+'/peer-site-sync/fields',request);
        return;
      }
      await this.transport.json(this.issueTarget(issue),this.transport.write('PATCH',{
        title:patch.title,description:patch.description,labels:patch.labels,dueDate:patch.dueDate,
        descriptionVersion:patch.description===undefined?undefined:issue.descriptionVersion,
        priorityId:patch.priority,statusId:patch.status,
        expectedStatusId:patch.status===undefined?undefined:issue.fields.status,
        ...taskcupMappedPatch(this.remoteFieldNames(patch.mapped,mappings,value=>value)),
      }));
      return;
    }
    const {status,mapped,...fields}=patch;
    let transitionId:string|undefined;
    if (status) {
      transitionId=parseRemote(jiraTransitions,await this.transport.json(path)).transitions.find(transition=>transition.to.id===status)?.id;
      if (!transitionId) throw new RemoteRejected('Mapped status transition is unavailable');
    }
    if (Object.keys(fields).length || Object.keys(mapped??{}).length) {
      await this.transport.json(this.issueTarget(issue),this.transport.write('PUT',{fields:{
        summary:fields.title,description:fields.description===undefined?undefined:
          this.transport.cloud?(fields.description?adf(fields.description):null):fields.description,
        labels:fields.labels,duedate:fields.dueDate,priority:fields.priority===undefined?undefined:{id:fields.priority},
        ...this.remoteFieldNames(mapped,mappings,(value,format)=>this.writeJiraValue(value,format)),
      }}));
    }
    if (transitionId) await this.transport.json(path,this.transport.write('POST',{transition:{id:transitionId}}));
  }

  private readMapped(source:Record<string,unknown>,mappings:readonly PeerSyncFieldMapping[]):MappedValues {
    return Object.fromEntries(mappings.flatMap(mapping=>{
      const raw=source[mapping.remoteField];
      if (raw===undefined) return [];
      const parsed=mappedValuesSchema.safeParse({value:this.transport.taskcup?raw:this.readJiraValue(raw,mapping.format)});
      return parsed.success?[[mapping.localField,parsed.data.value!]]:[];
    }));
  }

  private readJiraValue(raw:unknown,format:PeerSyncFieldMapping['format']):unknown {
    if (raw===null || format==='raw') return raw;
    if (format==='text') return readDescription(raw);
    if (format==='id') return idObject.safeParse(raw).data?.id;
    if (format==='ids') return idList.safeParse(raw).data?.map(({id})=>id);
    const person=jiraPerson.safeParse(raw).data;
    return this.transport.cloud?person?.accountId:person?.name??person?.key;
  }

  private remoteFieldNames<T>(values:MappedValues|undefined,mappings:readonly PeerSyncFieldMapping[],
    convert:(value:MappedValue,format:PeerSyncFieldMapping['format'])=>T) {
    return Object.fromEntries(mappings.flatMap(mapping=>{
      const value=values?.[mapping.localField];
      return value===undefined?[]:[[mapping.remoteField,convert(value,mapping.format)] as const];
    }));
  }

  private writeJiraValue(value:MappedValue,format:PeerSyncFieldMapping['format']):unknown {
    if (value===null || format==='raw') return value;
    if (format==='text' && typeof value==='string') return this.transport.cloud?adf(value):value;
    if (format==='id' && typeof value==='string') return {id:value};
    if (format==='ids' && Array.isArray(value)) return value.map(id=>({id}));
    if (format==='user' && typeof value==='string') return this.transport.cloud?{accountId:value}:{name:value};
    throw new RemoteRejected('Mapped Jira field does not match the selected format');
  }

  private async taskcupPages<T>(path:string,schema:z.ZodType<T>) {
    const page=z.object({items:z.array(schema),nextCursor:z.string().nullable()});
    const items:T[]=[];
    let cursor:string|null=null;
    do {
      const query=new URLSearchParams({limit:'100'});
      if (cursor) query.set('cursor',cursor);
      const batch=parseRemote(page,await this.transport.json(path+'?'+query));
      items.push(...batch.items);
      if (cursor && batch.nextCursor===cursor) throw new RemoteRejected('Invalid peer pagination');
      cursor=batch.nextCursor;
    } while (cursor);
    return items;
  }

  // A Taskcup peer names the IDs that its own items copy, so a pair configured on both sides recognizes them.
  private async itemSources(issue:RemoteIssue) {
    const reply=await this.transport.request(this.transport.api+this.issueTarget(issue)+'/peer-site-sync/item-sources',{},true);
    if (reply.status===404 || reply.status===410) return {comments:{},worklogs:{}};
    let body:unknown;
    try {body=JSON.parse(reply.body.toString('utf8'));} catch {throw new RemoteRejected('Peer returned unreadable JSON');}
    return parseRemote(itemSourcesSchema,body);
  }

  async comments(issue:RemoteIssue):Promise<PeerComment[]> {
    if (this.transport.taskcup) {
      const path=this.issueTarget(issue);
      let comments: z.infer<typeof taskcupPeerCommentSchema>[];
      try {
        comments=await this.taskcupPages(path+'/peer-site-sync/comments',taskcupPeerCommentSchema);
      } catch (error) {
        if (!(error instanceof RemoteUnavailable)) throw error;
        // Older Taskcups publish origin receipts in the same commit as the comment.
        // Reading the comments first avoids a missing receipt for a newly committed comment.
        const legacy=await this.taskcupPages(path+'/comments',taskcupComment);
        const sources=(await this.itemSources(issue)).comments;
        comments=legacy.map(comment=>({...comment,source:sources[comment.id]}));
      }
      return comments.filter(comment=>!comment.internal)
        .map(comment=>({id:comment.id,body:comment.body,version:comment.version,timestamp:timestamp(comment.editedAt??comment.createdAt),
          author:peerAuthorSchema.safeParse({name:comment.externalAuthor?.name??comment.author?.name}).data,source:comment.source,
          redactedAt:comment.redactedAt,moderationReceipt:comment.moderationReceipt,withheld:comment.withheld}));
    }
    const path=this.issueTarget(issue)+'/comment';
    const comments:PeerComment[]=[];
    let start=0;
    for (;;) {
      const data=parseRemote(jiraCommentPage,await this.transport.json(path+'?maxResults=100&expand=properties&startAt='+start));
      if (data.startAt!==start) throw new RemoteRejected('Invalid peer pagination');
      comments.push(...data.comments.map(comment=>{
        const internal=comment.properties?.some(property=>property.key==='sd.public.comment' &&
          Boolean(property.value && typeof property.value==='object' && 'internal' in property.value && property.value.internal===true));
        const restricted=Boolean(comment.visibility) || comment.jsdPublic===false || internal===true;
        const property=comment.properties?.find(property=>property.key===commentProperty)?.value;
        const metadata=property && typeof property==='object'?property as Record<string,unknown>:{};
        return {id:comment.id,restricted,body:restricted?'':readDescription(comment.body),timestamp:timestamp(comment.updated),
          author:restricted?undefined:peerAuthorSchema.safeParse(metadata.author).data??authorFromJira(comment.author),marker:metadata.requestId,
          source:restricted?undefined:idSchema.safeParse(metadata.sourceId).data};
      }));
      start+=data.comments.length;
      if (start>=data.total) return comments;
      if (!data.comments.length) throw new RemoteConflict();
    }
  }

  async addComment(issue:RemoteIssue,body:string,requestId:string,author?:PeerAuthor,sourceId?:string,redactedAt?:string,withheld?:boolean) {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/peer-site-sync/import-comments/'+encodeURIComponent(requestId):'/comment');
    const source=author?{name:author.name}:undefined;
    const payload=this.transport.taskcup?{body,author:source,sourceId,redactedAt:issue.writeVersion?redactedAt:undefined,...withheld && {withheld:true}}:{body:this.transport.cloud?adf(body):body,
      properties:[{key:commentProperty,value:{requestId,author:source,sourceId}}]};
    return parseRemote(z.object({id}),await this.transport.json(path,this.transport.write(this.transport.taskcup?'PUT':'POST',payload))).id;
  }

  mirroredText(text:string) {
    return this.transport.cloud?readDescription(adf(text)):text;
  }

  async editComment(issue:RemoteIssue,comment:PeerComment,body:string) {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/comments/':'/comment/')+encodeURIComponent(comment.id);
    await this.transport.json(path,this.transport.write(this.transport.taskcup?'PATCH':'PUT',{body:this.transport.cloud?adf(body):body,version:comment.version}));
  }

  async redactComment(issue:RemoteIssue,comment:PeerComment,body:string,redactedAt:string,withheld?:boolean) {
    if (!this.transport.taskcup) return this.editComment(issue,comment,body);
    // Older Taskcups can hide a removed copy and its history, but have no redaction operation.
    if (!issue.writeVersion) return this.removeComment(issue,comment.id);
    const path=this.issueTarget(issue)+'/peer-site-sync/comments/'+encodeURIComponent(comment.id)+'/redaction';
    await this.transport.json(path,this.transport.write('PUT',{body,version:comment.version,redactedAt,...withheld && {withheld:true}}));
  }

  async withdrawComment(issue:RemoteIssue,comment:PeerComment) {
    if (!this.transport.taskcup || !comment.moderationReceipt) return this.removeComment(issue,comment.id);
    const path=this.issueTarget(issue)+'/peer-site-sync/comments/'+encodeURIComponent(comment.id)+'/redaction';
    await this.transport.json(path,this.transport.write('PUT',{remove:true,version:comment.version}));
  }

  async commentModeration(projects:string[],issueId:string,copies:Witness[]) {
    return parseRemote(moderationResult,await this.transport.json('/peer-sync/changes/comment-moderation',
      this.transport.write('POST',{projects,issueId,copies})));
  }

  get isTaskcup() {return this.transport.taskcup;}

  async removeComment(issue:RemoteIssue,id:string) {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/comments/':'/comment/')+encodeURIComponent(id);
    await this.transport.request(this.transport.api+path,{method:'DELETE'},true);
  }

  async worklogs(issue:RemoteIssue):Promise<PeerWorklog[]> {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/worklogs':'/worklog');
    if (this.transport.taskcup) {
      let entries:Pick<z.output<typeof taskcupPeerWorklogSchema>,'id'|'seconds'|'startedAt'|'comment'|'updatedAt'|'visibility'|'externalAuthor'|'author'|'source'>[];
      try {
        entries=await this.taskcupPages(this.issueTarget(issue)+'/peer-site-sync/worklogs',taskcupPeerWorklogSchema);
      } catch (error) {
        if (!(error instanceof RemoteUnavailable)) throw error;
        // Old peers record the source and item in one transaction. Reading sources
        // last keeps a just-committed worklog from appearing without its receipt.
        const legacy=await this.taskcupPages(path,worklogSchema);
        const sources=(await this.itemSources(issue)).worklogs;
        entries=legacy.map(entry=>({...entry,source:sources[entry.id]}));
      }
      return entries.filter(entry=>entry.visibility===null).map(entry=>({
        id:entry.id,seconds:entry.seconds,startedAt:entry.startedAt,comment:entry.comment,
        timestamp:timestamp(entry.updatedAt),restricted:false,
        author:peerAuthorSchema.safeParse({name:entry.externalAuthor?.name??entry.author.name}).data,source:entry.source,
      }));
    }
    const entries:PeerWorklog[]=[];
    let start=0;
    for (;;) {
      const data=parseRemote(jiraWorklogPage,await this.transport.json(path+'?maxResults=100&expand=properties&startAt='+start));
      if (data.startAt!==start) throw new RemoteRejected('Invalid peer pagination');
      entries.push(...data.worklogs.map(entry=>{
        const restricted=Boolean(entry.visibility);
        const property=entry.properties?.find(value=>value.key===commentProperty)?.value;
        const metadata=property && typeof property==='object'?property as Record<string,unknown>:{};
        return {
          id:entry.id,seconds:entry.timeSpentSeconds,startedAt:new Date(entry.started).toISOString(),
          comment:restricted?'':readDescription(entry.comment),timestamp:timestamp(entry.updated),restricted,
          author:restricted?undefined:peerAuthorSchema.safeParse(metadata.author).data??authorFromJira(entry.author),
          marker:metadata.requestId,source:restricted?undefined:idSchema.safeParse(metadata.sourceId).data,
        };
      }));
      start+=data.worklogs.length;
      if (start>=data.total) return entries;
      if (!data.worklogs.length) throw new RemoteConflict();
    }
  }

  async addWorklog(issue:RemoteIssue,values:WorklogValues,requestId:string,author?:PeerAuthor,sourceId?:string) {
    const source=author?{name:author.name}:undefined;
    if (this.transport.taskcup) {
      const path=this.issueTarget(issue)+'/peer-site-sync/import-worklogs/'+encodeURIComponent(requestId);
      return parseRemote(z.object({id:idSchema}),await this.transport.json(path,this.transport.write('PUT',{...values,author:source,sourceId}))).id;
    }
    return parseRemote(z.object({id}),await this.transport.json(this.issueTarget(issue)+'/worklog?adjustEstimate=leave',
      this.transport.write('POST',{...this.jiraWorklogValues(values),properties:[{key:commentProperty,value:{requestId,author:source,sourceId}}]}))).id;
  }

  private jiraWorklogValues(values:WorklogValues) {
    return {
      timeSpentSeconds:values.seconds,started:values.startedAt.replace(/Z$/u,'+0000'),
      comment:this.transport.cloud?(values.comment?adf(values.comment):null):values.comment,
    };
  }

  async editWorklog(issue:RemoteIssue,id:string,values:WorklogValues) {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/worklogs/':'/worklog/')+encodeURIComponent(id);
    await this.transport.json(path+(this.transport.taskcup?'':'?adjustEstimate=leave'),this.transport.write(this.transport.taskcup?'PATCH':'PUT',
      this.transport.taskcup?{...values,adjustment:{mode:'leave'}}:this.jiraWorklogValues(values)));
  }

  async removeWorklog(issue:RemoteIssue,id:string) {
    const path=this.issueTarget(issue)+(this.transport.taskcup?'/worklogs/':'/worklog/')+encodeURIComponent(id);
    await this.transport.request(this.transport.api+path+(this.transport.taskcup?'':'?adjustEstimate=leave'),{method:'DELETE'},true);
  }

  async issueLinks(issue:RemoteIssue):Promise<PeerIssueLink[]> {
    if (this.transport.taskcup) return (await this.taskcupPages(this.issueTarget(issue)+'/links',issueLinkSchema))
      .map(link=>({id:link.id,type:link.type,inward:false,other:{id:link.issue.id,key:link.issue.key}}));
    const data=parseRemote(jiraIssueLinks,await this.transport.json(this.issueTarget(issue)+'?fields=issuelinks,security'));
    if (data.id!==issue.id || data.fields.security) throw new RemoteUnavailable();
    return data.fields.issuelinks.flatMap(link=>{
      const inward=Boolean(link.inwardIssue && link.inwardIssue.id!==issue.id);
      const other=inward?link.inwardIssue:link.outwardIssue;
      return other&&other.id!==issue.id?[{id:link.id,type:link.type.id,inward,other}]:[];
    });
  }

  async addIssueLink(issue:RemoteIssue,mapping:PeerSyncLinkMapping,other:{id:string;key:string}) {
    if (this.transport.taskcup) return parseRemote(issueLinkSchema,await this.transport.json(this.issueTarget(issue)+'/links',
      this.transport.write('POST',{type:mapping.remoteType,targetKey:other.key}))).id;
    await this.transport.json('/issueLink',this.transport.write('POST',{
      type:{id:mapping.remoteType},inwardIssue:{key:mapping.inward?other.key:issue.key},outwardIssue:{key:mapping.inward?issue.key:other.key},
    }));
    const created=(await this.issueLinks(issue)).find(link=>
      link.type===mapping.remoteType && link.inward===mapping.inward && link.other.id===other.id);
    if (!created) throw new RemoteConflict();
    return created.id;
  }

  async removeIssueLink(issue:RemoteIssue,id:string) {
    const path=(this.transport.taskcup?this.issueTarget(issue)+'/links/':'/issueLink/')+encodeURIComponent(id);
    await this.transport.request(this.transport.api+path,{method:'DELETE'},true);
  }

  async attachments(issue:RemoteIssue) {
    if (this.transport.taskcup) {
      try {
        const files=await this.taskcupPages(this.issueTarget(issue)+'/peer-site-sync/attachments',taskcupPeerAttachmentSchema);
        return files.map(({source,...file})=>({...file,source:source??undefined}));
      } catch (error) {
        if (!(error instanceof RemoteUnavailable)) throw error;
        return this.taskcupPages(this.issueTarget(issue)+'/attachments',taskcupAttachment);
      }
    }
    const details=parseRemote(jiraAttachments,await this.transport.json(this.issueTarget(issue)+'?fields=attachment,security'));
    if (details.id!==issue.id || details.fields.security) throw new RemoteUnavailable();
    return details.fields.attachment.map(jiraFile);
  }

  async download(issue:RemoteIssue,attachment:PeerAttachment) {
    const id=encodeURIComponent(attachment.id);
    const url=this.transport.taskcup?this.transport.api+this.issueTarget(issue)+'/attachments/'+id
      :this.transport.cloud?this.transport.api+'/attachment/content/'+id+'?redirect=false':this.dcAttachment(attachment);
    const chunkSize=outboundConfig().maxBytes;
    if (attachment.size<=chunkSize) {
      const reply=await this.transport.request(url);
      if (reply.body.length!==attachment.size) throw new RemoteConflict();
      return reply.body;
    }
    const chunks:Buffer[]=[];
    for (let start=0;start<attachment.size;start+=chunkSize) {
      const end=Math.min(start+chunkSize,attachment.size)-1;
      const reply=await this.transport.request(url,{headers:{range:`bytes=${start}-${end}`}});
      if (reply.status!==206 || reply.body.length!==end-start+1 ||
          reply.headers['content-range']!==`bytes ${start}-${end}/${attachment.size}`) throw new RemoteConflict();
      chunks.push(reply.body);
    }
    return Buffer.concat(chunks,attachment.size);
  }

  private dcAttachment(attachment:PeerAttachment) {
    if (!attachment.content) throw new RemoteRejected('Data Center did not provide an attachment URL');
    const url=new URL(attachment.content);
    const site=new URL(this.transport.site.baseUrl);
    const prefix=site.pathname.replace(/\/$/u,'')+'/secure/attachment/'+encodeURIComponent(attachment.id)+'/';
    if (url.origin!==site.origin || !url.pathname.startsWith(prefix) || url.search || url.hash)
      throw new RemoteRejected('Data Center attachment URL is outside the connected site');
    return url.href;
  }

  async addAttachment(issue:RemoteIssue,file:PeerAttachment,content:Buffer,sourceId:string) {
    const multipartData=multipart(file.name,content);
    if (this.transport.taskcup) {
      const query=new URLSearchParams({sourceId});
      try {
        return parseRemote(z.object({id:idSchema}),await this.transport.json(this.issueTarget(issue)+'/peer-site-sync/import-attachments?'+query,
          {method:'PUT',...multipartData})).id;
      } catch (error) {
        if (!(error instanceof RemoteUnavailable)) throw error;
      }
    }
    const result=await this.transport.json(this.issueTarget(issue)+'/attachments',{method:'POST',...multipartData,
      headers:{...multipartData.headers,...!this.transport.taskcup&&{'x-atlassian-token':'no-check'}}});
    return this.transport.taskcup?parseRemote(taskcupAttachment,result).id:parseRemote(z.array(remoteAttachment).nonempty(),result)[0]!.id;
  }

  async removeAttachment(issue:RemoteIssue,id:string) {
    const path=(this.transport.taskcup?this.issueTarget(issue)+'/attachments/':'/attachment/')+encodeURIComponent(id);
    await this.transport.request(this.transport.api+path,{method:'DELETE'},true);
  }
}
