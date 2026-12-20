import {canonicalJson,documentToMarkdown,documentToText,type RichDocument} from '@taskcup/shared';
import {documentFiles,sameLinks} from './description-references';
import {fingerprint} from './field-merge';
import type {SourceText,WritableField} from './project-source';
import type {Baseline,Fingerprints} from './sync-store';

const pairFields=['title','description','labels','dueDate','status','priority'] as const;
// Title and due date have the same form on both sides; descriptions are compared through their own baselines only.
export const comparable=new Set<string>(['title','dueDate']);

// Stands for a value the source keeps private, which is neither empty nor any value Taskcup can have.
export const privateValue='private-field';
export const privateHash=fingerprint(privateValue);

export type WritebackSides={local:Fingerprints;remote:Fingerprints;
  localTimes:Partial<Record<WritableField,number>>;localUpdated:number;remoteUpdated:number;observedAt:number};
export type WritebackPlan={outbound:WritableField[];inbound:WritableField[];conflicts:{field:WritableField;winner:'taskcup'|'remote';hidden?:true}[];
  // A Taskcup edit the source cannot receive keeps the issue protected from incoming values, as in a one-way transfer.
  kept:boolean;
  // Outbound fields the source changed again before the write was confirmed: its value is a source edit on top of that write.
  superseded?:WritableField[];
  // Outbound fields the source has kept in another place since the write, so that nothing tells whether it has them.
  moved?:WritableField[]};

// The same rule as pair synchronization with Jira: a source edit wins a conflict only when the source dates it
// inside the observation window and later than the Taskcup edit of that field. A source dates whole issues, so its
// update time belongs to the conflicting fields only when no other field changed there; otherwise the field has
// no time of its own and Taskcup keeps it, as pair synchronization does without a Jira field timestamp.
function winner(field:WritableField,sides:WritebackSides,dated:boolean) {
  const local=sides.localTimes[field]??sides.localUpdated;
  return dated && sides.remoteUpdated<=sides.observedAt && sides.remoteUpdated>local?'remote' as const:'taskcup' as const;
}

// Waiting: fields with an edit that waits for the source. They go nowhere and protect nothing but themselves.
export function planWriteback(writable:readonly WritableField[],baseline:Baseline,sides:WritebackSides,remainderChanged:boolean,
  waiting:readonly WritableField[]=[]):WritebackPlan {
  const plan:WritebackPlan={outbound:[],inbound:[],conflicts:[],kept:remainderChanged};
  const isWritable=(field:string)=>(writable as readonly string[]).includes(field);
  const dated=pairFields.every(field=>baseline.remote[field]===sides.remote[field] ||
    isWritable(field) && baseline.local[field]!==sides.local[field]);
  for (const field of pairFields) {
    const localEdited=baseline.local[field]!==sides.local[field];
    const remoteEdited=baseline.remote[field]!==sides.remote[field];
    if (!isWritable(field)) {
      if (localEdited) plan.kept=true;
      continue;
    }
    const name=field as WritableField;
    if (waiting.includes(name)) continue;
    if (!localEdited) {
      if (remoteEdited) plan.inbound.push(name);
      continue;
    }
    if (!remoteEdited) {
      plan.outbound.push(name);
      continue;
    }
    if (comparable.has(field) && sides.local[field]===sides.remote[field]) continue;
    // Taskcup never saw the value that was private, so an edit made meanwhile was not meant to replace it.
    const hidden=baseline.remote[field]===privateHash;
    const chosen=hidden?'remote':sides.remote[field]===privateHash?'taskcup':winner(name,sides,dated);
    plan.conflicts.push({field:name,winner:chosen,...hidden&&{hidden}});
    (chosen==='taskcup'?plan.outbound:plan.inbound).push(name);
  }
  return plan;
}

// A description reaches the source in its markup, so what the source shows of a written description is compared by
// forms its markup keeps: the text without formatting, and the Markdown a Markdown source keeps as it is.
const textForm=(text:string)=>fingerprint(text.replace(/\s+/gu,' ').trim());
type DescriptionCopy={document?:RichDocument|null;text?:string;pairText?:string;plain?:true};
export function shownDescription(description:DescriptionCopy) {
  const {document,text,pairText}=description;
  const forms=[...document?[documentToText(document),documentToMarkdown(document)]:[],text,pairText];
  return [...new Set(forms.filter((form):form is string=>form!==undefined).map(textForm))];
}

// People agree on what they see: the text, its files and where its links lead, in whatever markup each side keeps them.
// A source of plain text shows the words alone.
const files=({document}:DescriptionCopy)=>documentFiles(document).sort().join();
export function sameDescription(local:DescriptionCopy,source:DescriptionCopy) {
  const shown=shownDescription(source);
  return (source.plain || files(local)===files(source)) && sameLinks(local.document,source.document) && shownDescription(local).some(form=>shown.includes(form));
}

type SourceCopy=Pick<SourceText,'document'|'text'|'pairText'>;
// The description as the source has it, with its formatting: a change that leaves the text as it was shows here.
export const descriptionState=({document,text,pairText}:SourceCopy)=>fingerprint(pairText??(document?canonicalJson(document):text));

export type Shown=Partial<Record<WritableField,readonly string[]>>;
// Before: the source description the request replaces; earlier requests of the same turn had a reply and need none.
// Places: where the source kept the fields when they were sent.
export type PendingWrite={fields:readonly WritableField[];local:Fingerprints;shown?:Shown;before?:string;places?:SourcePlaces};
export type SourcePlaces=Partial<Record<WritableField,string>>;
// An edit the source does not have: made for another place than the one the source uses now, whose name and value are kept
// here, or refused by the source, which has no place here.
export type HeldEdits=Partial<Record<WritableField,{place?:string;local?:string;remote?:string;conflict?:true;display?:string|null}>>;
// Written: fields whose source copy came from Taskcup, without what the source cannot show.
// Guarded: an edit the source cannot receive protects the whole issue, and this version has compared it with the source.
// Files: those the Taskcup description showed when both sides last agreed on it.
// Markup: the source text of the description right after Taskcup wrote it, so that anything added there later is told apart.
export type WritebackBaseline=Baseline & {pending?:PendingWrite;written?:WritableField[];held?:HeldEdits;guarded?:true;files?:string[];markup?:string};

export function acknowledge(baseline:WritebackBaseline,field:WritableField,local:string|undefined,remote:string|undefined) {
  baseline.local[field]=local;
  baseline.remote[field]=remote;
  baseline.written=[...new Set([...baseline.written??[],field])];
}

// Taskcup has not seen the value the source holds now, so it arrives as any source edit does. A value nobody has seen equals none.
const unseenValue='';
export function supersede(baseline:WritebackBaseline,field:WritableField) {
  baseline.remote[field]=unseenValue;
  baseline.written=baseline.written?.filter(name=>name!==field);
}

// A write saved before its request and never acknowledged reached the source when the source shows what was sent, in the
// place it was sent to: the same value for a field of the same form on both sides, and the sent title, which carries no
// Taskcup address. A description is compared by its text, which an edit of formatting alone leaves as it was, so it must
// also differ from what the source had before the request.
export const samePlace=(written:SourcePlaces|undefined,read:SourcePlaces|undefined)=>(field:WritableField)=>written?.[field]===read?.[field];
export function landedFields(pending:PendingWrite,remote:Fingerprints,description:SourceCopy,places:SourcePlaces|undefined):WritableField[] {
  const shown=shownDescription(description);
  return pending.fields.filter(samePlace(pending.places,places)).filter(field=>remote[field]!==undefined && (comparable.has(field)
    ?remote[field]===pending.local[field] || Boolean(pending.shown?.[field]?.includes(remote[field]))
    :pending.before!==descriptionState(description) && Boolean(pending.shown?.[field]?.some(form=>shown.includes(form)))));
}

const pick=<T>(values:Partial<Record<string,T>>|undefined,fields:readonly WritableField[])=>
  Object.fromEntries(Object.entries(values??{}).filter(([field])=>(fields as readonly string[]).includes(field))) as Partial<Record<WritableField,T>>;

// An unanswered field needs a readable copy from its own column, even if the user took the edit back.
function unanswered(pending:PendingWrite,places:SourcePlaces|undefined,local:Fingerprints,remote:Fingerprints) {
  const same=samePlace(pending.places,places),fields=pending.fields.filter(field=>same(field)?remote[field]===undefined:local[field]===pending.local[field]);
  return fields.length?{...pending,fields,local:pick(pending.local,fields) as Fingerprints,shown:pick(pending.shown,fields),
    places:pick(pending.places,fields)}:undefined;
}

export const joinPending=(earlier:PendingWrite|undefined,next:PendingWrite):PendingWrite=>earlier?{
  fields:[...new Set([...earlier.fields,...next.fields])],local:{...earlier.local,...next.local},shown:{...earlier.shown,...next.shown},
  places:{...earlier.places,...pick(next.places,next.fields)},before:next.before??earlier.before}:next;

// The baseline takes both sides of a write that reached the source as an acknowledgement would, so the source copy of the
// written value is not mistaken for a source edit. A write that did not land stays a Taskcup edit, and a source edit made
// instead of it meets that edit as a conflict.
export function acknowledgeWrite(baseline:WritebackBaseline,remote:Fingerprints,description:SourceCopy,places?:SourcePlaces,local?:Fingerprints):WritebackBaseline {
  const {pending,...next}=structuredClone(baseline);
  if (!pending) return next;
  for (const field of landedFields(pending,remote,description,places)) {
    if (baseline.remote[field]===undefined) continue;
    acknowledge(next,field,pending.local[field],remote[field]);
    // Nobody has seen the source text between that write and now.
    if (field==='description') delete next.markup;
    if (places?.[field]!==undefined) next.mappings[field]=places[field];
    delete next.held?.[field];
  }
  const waiting=unanswered(pending,places,local??pending.local,remote);
  return {...next,...waiting&&{pending:waiting}};
}
