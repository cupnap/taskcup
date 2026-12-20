import {z} from 'zod';
import {parseRecords} from '../project-records';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourcePerson,type SourceProject,type SourceWebLink} from '../project-source';
import {connection,linearId,nextCursor,pageInfoFields,personShape,read,timestamp,userFields,type LinearClient} from './linear-http';
import {linearFiles,type LinearContext} from './linear-issues';
import {linearText} from './linear-text';
import {linearUploads,uploadReference,type LinearUpload} from './linear-uploads';
import {uploadIdPrefix} from './upload-id';

const pageSize=50;
const comment=z.object({id:linearId,body:z.string(),createdAt:timestamp,updatedAt:timestamp,user:personShape.nullable()});
const attachment=z.object({id:linearId,title:z.string(),subtitle:z.string().nullish(),url:z.string().max(4096),createdAt:timestamp,updatedAt:timestamp,creator:personShape.nullable()});
const kinds={
  comment:{field:'comments',selection:`id body createdAt updatedAt user { ${userFields} }`},
  attachment:{field:'attachments',selection:`id title subtitle url createdAt updatedAt creator { ${userFields} }`},
} as const;
const owner=z.object({id:linearId,trashed:z.boolean().nullable(),team:z.object({id:linearId})});
const attachmentQuery=`query LinearAttachment($id: String!) { attachment(id: $id) { id url issue { id trashed team { id } } } }`;
const textQuery=`query LinearIssueTexts($id: String!, $after: String) {
  issue(id: $id) { id trashed team { id } description createdAt creator { ${userFields} }
    comments(first: 100, after: $after) { nodes { id body createdAt user { ${userFields} } } ${pageInfoFields} } }
}`;
const texts=z.object({issue:owner.extend({description:z.string().nullable(),createdAt:timestamp,creator:personShape.nullable(),
  comments:connection(z.object({id:linearId,body:z.string(),createdAt:timestamp,user:personShape.nullable()}))})});

function detailQuery(kind:keyof typeof kinds) {
  const {field,selection}=kinds[kind];
  return `query LinearIssueDetails($id: String!, $after: String) {
  issue(id: $id) { id trashed team { id } ${field}(first: ${pageSize}, after: $after) { nodes { ${selection} } ${pageInfoFields} } }
}`;
}

function visible(project:SourceProject,issue:SourceIssueIdentity,row:z.output<typeof owner>) {
  if (row.id!==issue.id || row.team.id!==project.id || row.trashed) throw new SourceFailure('unavailable');
}

function fileName(title:string) {
  const name=Array.from(title.replace(/[\0-\x1f\x7f/\\]/gu,'_').trim()).slice(0,255).join('');
  return name||'attachment';
}

type EmbeddedUpload=LinearUpload & {issueBody:boolean;publicCommentIds:string[];created:string;author:SourcePerson|null};

// Uploads embedded in the description and in comments, with the texts that show them. Every Linear comment is public to the team.
async function embeddedUploads(client:LinearClient,project:SourceProject,issue:SourceIssueIdentity) {
  const found=new Map<string,EmbeddedUpload>();
  const isUpload=(url:string)=>client.isUpload(url);
  const add=(text:string|null,created:string,author:SourcePerson|null,comment?:string)=>{
    for (const upload of linearUploads(text,isUpload)) {
      const file=found.get(upload.id)??{...upload,issueBody:false,publicCommentIds:[],created,author};
      if (comment) file.publicCommentIds.push(comment);
      else file.issueBody=true;
      if (Date.parse(created)<Date.parse(file.created)) Object.assign(file,{created,author});
      found.set(upload.id,file);
    }
  };
  const seen=new Set<string>();
  let after:string|null=null;
  do {
    const data:z.output<typeof texts>['issue']=(await client.query(textQuery,{id:read(linearId,issue.id),after},texts,after!==null)).issue;
    visible(project,issue,data);
    if (after===null) add(data.description,data.createdAt,data.creator);
    for (const comment of data.comments.nodes) add(comment.body,comment.createdAt,comment.user,comment.id);
    after=nextCursor(data.comments.pageInfo,after);
    if (after!==null && seen.has(after)) throw new SourceFailure('invalid-response');
    if (after!==null) seen.add(after);
  } while (after!==null);
  return found;
}

async function probed(client:LinearClient,id:string,url:string,problems:RecordProblem[]) {
  const file=await client.probe(url).catch((error:unknown)=>{
    if (error instanceof SourceFailure && error.reason==='unavailable') return undefined;
    throw error;
  });
  if (!file) {problems.push({id,reason:'unavailable'});return;}
  if (file.size===undefined) {problems.push(rejectedRecord(id,new SourceFailure('invalid-response')));return;}
  return {size:file.size,mediaType:file.mediaType};
}

async function files(client:LinearClient,rows:unknown[],embedded:Map<string,EmbeddedUpload>) {
  const problems:RecordProblem[]=[],items:SourceItem[]=[],links:SourceWebLink[]=[];
  const parsed=parseRecords(rows,raw=>read(attachment,raw));
  problems.push(...parsed.problems);
  for (const file of parsed.items) {
    // Linear attachments are mostly links (pull requests, documents, URLs). Only uploaded files have bytes to transfer.
    if (!client.isUpload(file.url)) {
      links.push({id:file.id,title:file.title,url:file.url,...file.subtitle&&{summary:file.subtitle}});
      continue;
    }
    // The same upload shown in the text is this attachment, not a second file.
    for (const [id,upload] of embedded) if (upload.reference===uploadReference(file.url)) embedded.delete(id);
    const found=await probed(client,file.id,file.url,problems);
    if (found) items.push({kind:'attachment',id:file.id,name:fileName(file.title),...found,author:file.creator,created:file.createdAt,updated:file.updatedAt});
  }
  for (const upload of embedded.values()) {
    const found=await probed(client,upload.id,upload.url,problems);
    if (found) items.push({kind:'attachment',id:upload.id,name:upload.name,...found,author:upload.author,created:upload.created,
      updated:upload.created,...upload.issueBody&&{issueBody:true as const},...upload.publicCommentIds.length&&{publicCommentIds:upload.publicCommentIds}});
  }
  return {items,problems,links};
}

// 1.3.0 passed over attachments that are links.
export const linearRevisedDetails:readonly SourceItem['kind'][]=['attachment'];

export async function linearDetails(client:LinearClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:LinearContext):Promise<SourcePage<SourceItem>> {
  if (kind==='worklog') return {items:[],next:null};
  const {field}=kinds[kind];
  const response=z.object({issue:owner.extend({comments:z.unknown().optional(),attachments:z.unknown().optional()})});
  const data=(await client.query(detailQuery(kind),{id:read(linearId,issue.id),after:cursor},response,cursor!==null)).issue;
  visible(project,issue,data);
  const page=read(connection(z.unknown()),data[field]);
  const next=nextCursor(page.pageInfo,cursor);
  if (kind==='attachment') return {...await files(client,page.nodes,cursor===null?await embeddedUploads(client,project,issue):new Map()),next};
  const isUpload=(url:string)=>client.isUpload(url);
  const uploads=(await linearFiles(context,[issue.id])).get(issue.id);
  const parsed=parseRecords<SourceItem>(page.nodes,raw=>{
    const c=read(comment,raw);
    return {kind:'comment',id:c.id,author:c.user,created:c.createdAt,updated:c.updatedAt,restricted:false,
      body:linearText(c.body,{projectKey:project.key,baseUrl:context.baseUrl,isUpload,issueKey:issue.key,files:uploads,
        targetKey:context.targetKey,cardPath:context.cardPath})};
  });
  return {...parsed,next};
}

export async function readLinearAttachment(client:LinearClient,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,
  onReference?:(reference:string)=>void) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes<1) throw new SourceFailure('invalid-response');
  if (id.startsWith(uploadIdPrefix)) {
    const upload=(await embeddedUploads(client,project,issue)).get(id);
    if (!upload) throw new SourceFailure('unavailable');
    const bytes=await client.download(upload.url,maxBytes);
    onReference?.(upload.reference);
    return bytes;
  }
  const shape=z.object({attachment:z.object({id:linearId,url:z.string().max(4096),issue:owner})});
  const {attachment:file}=await client.query(attachmentQuery,{id:read(linearId,id)},shape);
  if (file.id!==id) throw new SourceFailure('unavailable');
  visible(project,issue,file.issue);
  const bytes=await client.download(file.url,maxBytes);
  const reference=uploadReference(file.url);
  if (reference) onReference?.(reference);
  return bytes;
}
