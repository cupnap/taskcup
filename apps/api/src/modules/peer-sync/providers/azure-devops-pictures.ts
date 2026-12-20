import {z} from 'zod';
import {SourceFailure,type SourceProject} from '../project-source';
import type {AzureDevOpsClient} from './azure-devops-http';
import {commentImages,descriptionImages,measuredImages,type ShownImage} from './azure-devops-images';
import type {WorkItem} from './azure-devops-records';
import {interrupted,recordBudgetMs} from './record-budget';
import {pauseFor,pauseLeft} from './source-pause';

// The text that shows a picture: the description, or the page of comments that starts there.
const place=z.string().max(4096).nullable().optional();
export type PicturePlace=z.infer<typeof place>;
const found=z.strictObject({id:z.string().uuid(),name:z.string().max(1000),created:z.string().max(100),size:z.number().int().nonnegative().optional(),
  author:z.strictObject({id:z.string(),name:z.string(),email:z.string().optional(),active:z.boolean()}).nullable()});
// What is read and what is left. Files already read or waiting are in "read", so a picture shown twice keeps its first date.
// "comments" is the next text to look into, the description while it is absent. Pictures wait in "queue" until they are stored, and
// the texts after them are not read before that. "limit" is the size of a page that fits what the source allows at once, and "team" the
// name under which the work item was already found in this project.
const position=z.strictObject({comments:place,ended:z.literal(true).optional(),read:z.array(z.string().uuid()).max(10_000),links:z.number().int().nonnegative().optional(),
  team:z.string().max(1000).optional(),limit:z.number().int().positive().optional(),queue:z.strictObject({comments:place,images:z.array(found).min(1)}).optional()});
export type Position=z.infer<typeof position>;
const pageSize=20,commentPages=5;

export function resumed(cursor:string|null):Position {
  if (cursor===null) return {read:[],links:0};
  const links=/^links:(\d{1,4})$/u.exec(cursor)?.[1];
  if (links) return {read:[],links:Number(links)};
  try {return position.parse(JSON.parse(cursor));}
  catch {throw new SourceFailure('invalid-cursor');}
}

async function lookedInto(client:AzureDevOpsClient,project:SourceProject,item:WorkItem,at:Position,attached:ReadonlySet<string>):Promise<Position> {
  const described=at.comments===undefined;
  const {images,next}=described?{images:descriptionImages(item,project,client.base),next:item.fields['System.CommentCount']===0?undefined:null}:
    await commentImages(client,project,item,at.comments!).then(page=>({images:page.images,next:page.next??undefined}));
  const known=new Set([...attached,...at.read]),fresh=new Map<string,ShownImage>();
  for (const image of images) if (!known.has(image.id) && !fresh.has(image.id)) fresh.set(image.id,image);
  return {...at,comments:next,ended:next===undefined?true:undefined,read:[...at.read,...fresh.keys()],
    ...fresh.size && {queue:{comments:at.comments,images:[...fresh.values()]}}};
}

// Looks through the texts up to the first one that shows a picture, or past it when the pictures are only listed. Whatever was read
// before the source asks to wait is kept.
export async function nextPictures(client:AzureDevOpsClient,project:SourceProject,item:WorkItem,at:Position,attached:ReadonlySet<string>,
  queued=true):Promise<{at:Position;stopped?:unknown}> {
  const started=Date.now();
  for (let texts=0;!at.queue && !at.ended;texts++) {
    if (texts && (texts>commentPages || pauseLeft()>0 || Date.now()-started>=recordBudgetMs)) break;
    try {
      at=await lookedInto(client,project,item,at,attached);
      if (!queued) at={...at,queue:undefined};
    }
    catch (error) {return {at,stopped:error};}
  }
  return {at};
}

// The pictures of the queue that can be stored now. Each size costs a request and is kept even if another one is refused.
export async function measuredPictures(client:AzureDevOpsClient,project:SourceProject,at:Position) {
  if (!at.queue) return {items:[],problems:[],at,rest:at};
  const {comments,images}=at.queue;
  const {items,problems,stopped}=await measuredImages(client,project,images.slice(0,at.limit??pageSize));
  const sizes=new Map(items.map(item=>[item.id,item.size])),lost=new Set(problems.map(problem=>problem.id));
  const queued=(left:typeof images):Position=>({...at,queue:left.length?{comments,images:left}:undefined});
  const present=images.filter(image=>!lost.has(image.id));
  return {items,problems,stopped,at:queued(present.map(image=>({...image,size:sizes.get(image.id)??image.size}))),
    rest:queued(present.filter(image=>!sizes.has(image.id)))};
}

// The keys keep one order, so the same position is the same text.
export const cursorOf=(at:Position)=>JSON.stringify(position.parse(at));

// Nothing new to keep means that the source refused the very first request.
export function keptOrRefused(cursor:string|null,at:Position,error:unknown) {
  const next=cursorOf(at);
  if (next===cursor || !interrupted(error)) throw error;
  if (error instanceof SourceFailure) pauseFor(error.retryAfterMs);
  return next;
}
