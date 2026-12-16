import {canonicalJson,documentToMarkdown,documentToText,type RichDocument} from '@taskcup/shared';
import {fingerprint} from './field-merge';
import type {SourceText,WritableField} from './project-source';
import type {Baseline,Fingerprints} from './sync-store';

const pairFields=['title','description','labels','dueDate','status','priority'] as const;
// Title and due date have the same form on both sides; descriptions are compared through their own baselines only.
const comparable=new Set<string>(['title','dueDate']);

// Stands for a value the source keeps private, which is neither empty nor any value Taskcup can have.
export const privateValue='private-field';
const privateHash=fingerprint(privateValue);

export type WritebackSides={local:Fingerprints;remote:Fingerprints;
  localTimes:Partial<Record<WritableField,number>>;localUpdated:number;remoteUpdated:number;observedAt:number};
export type WritebackPlan={outbound:WritableField[];inbound:WritableField[];conflicts:{field:WritableField;winner:'taskcup'|'remote';hidden?:true}[];
  // A Taskcup edit the source cannot receive keeps the issue protected from incoming values, as in a one-way transfer.
  kept:boolean};

// The same rule as pair synchronization with Jira: a source edit wins a conflict only when the source dates it
// inside the observation window and later than the Taskcup edit of that field. A source dates whole issues, so its
// update time belongs to the conflicting fields only when no other field changed there; otherwise the field has
// no time of its own and Taskcup keeps it, as pair synchronization does without a Jira field timestamp.
function winner(field:WritableField,sides:WritebackSides,dated:boolean) {
  const local=sides.localTimes[field]??sides.localUpdated;
  return dated && sides.remoteUpdated<=sides.observedAt && sides.remoteUpdated>local?'remote' as const:'taskcup' as const;
}

export function planWriteback(writable:readonly WritableField[],baseline:Baseline,sides:WritebackSides,remainderChanged:boolean):WritebackPlan {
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
export function shownDescription(description:{document?:RichDocument|null;text?:string;pairText?:string}) {
  const {document,text,pairText}=description;
  const forms=[...document?[documentToText(document),documentToMarkdown(document)]:[],text,pairText];
  return [...new Set(forms.filter((form):form is string=>form!==undefined).map(textForm))];
}

type SourceCopy=Pick<SourceText,'document'|'text'|'pairText'>;
// The description as the source has it, with its formatting: a change that leaves the text as it was shows here.
export const descriptionState=({document,text,pairText}:SourceCopy)=>fingerprint(pairText??(document?canonicalJson(document):text));

export type Shown=Partial<Record<WritableField,readonly string[]>>;
// Before: the source description the request replaces; earlier requests of the same turn had a reply and need none.
export type PendingWrite={fields:readonly WritableField[];local:Fingerprints;shown?:Shown;before?:string};
// Written: fields whose source copy came from Taskcup, without what the source cannot show.
export type WritebackBaseline=Baseline & {pending?:PendingWrite;written?:WritableField[]};

export function acknowledge(baseline:WritebackBaseline,field:WritableField,local:string|undefined,remote:string|undefined) {
  baseline.local[field]=local;
  baseline.remote[field]=remote;
  baseline.written=[...new Set([...baseline.written??[],field])];
}

// A write saved before its request and never acknowledged reached the source when the source shows what was sent:
// the same value for a field of the same form on both sides, and the sent title, which carries no Taskcup address. A
// description is compared by its text, which an edit of formatting alone leaves as it was, so it must also differ from
// what the source had before the request. The baseline then takes both sides as an acknowledgement would, so the source
// copy of the written value is not mistaken for a source edit.
// A write that did not land stays a Taskcup edit, and a source edit made instead of it meets that edit as a conflict.
export function landedFields(pending:PendingWrite,remote:Fingerprints,description:SourceCopy):WritableField[] {
  const shown=shownDescription(description);
  return pending.fields.filter(field=>comparable.has(field)
    ?remote[field]!==undefined && (remote[field]===pending.local[field] || Boolean(pending.shown?.[field]?.includes(remote[field])))
    :pending.before!==descriptionState(description) && Boolean(pending.shown?.[field]?.some(form=>shown.includes(form))));
}

export function acknowledgeWrite(baseline:WritebackBaseline,remote:Fingerprints,description:SourceCopy):WritebackBaseline {
  const {pending,...rest}=baseline;
  if (!pending) return baseline;
  const next:WritebackBaseline={...rest,local:{...rest.local},remote:{...rest.remote}};
  for (const field of landedFields(pending,remote,description)) acknowledge(next,field,pending.local[field],remote[field]);
  return next;
}
