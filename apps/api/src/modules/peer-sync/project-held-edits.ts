import {characterLength,clipCharacters,type RichDocument} from '@taskcup/shared';
import {acknowledge,acknowledgeWrite,comparable,privateHash,sameDescription,type HeldEdits,type SourcePlaces,type WritebackBaseline,type WritebackSides} from './project-writeback-merge';
import type {SourceIssue,SourceText,WritableField} from './project-source';
import {withoutSecrets} from './source-url';
import type {Fingerprints} from './sync-store';

const entries=(held:HeldEdits|undefined)=>Object.entries(held??{}) as [WritableField,NonNullable<HeldEdits[WritableField]>][];
export const heldFields=(baseline:WritebackBaseline|null)=>entries(baseline?.held).map(([field])=>field);
type Reading=Pick<WritebackSides,'local'|'remote'> & {automatic?:SourcePlaces;legacy?:boolean;disabled?:boolean;unread?:readonly string[];description?:Pick<SourceText,'text'|'document'|'pairText'|'plain'>;
  // The Taskcup description in the form the source would show it.
  localDescription?:{text?:string;document?:RichDocument}};

// An unanswered request to an earlier column has nothing left to decide once both sides agree.
function settle(baseline:WritebackBaseline,field:WritableField,local:string|undefined,remote:string) {
  acknowledge(baseline,field,local,remote);
  const fields=baseline.pending?.fields.filter(name=>name!==field);
  if (fields?.length) baseline.pending={...baseline.pending!,fields};
  else delete baseline.pending;
}

// The baseline owns the column and the source value the edit was based on. A held field remembers
// the local edit and the latest reading, even when it came from a different column.
export function followPlaces(writable:readonly WritableField[],baseline:WritebackBaseline,places:SourcePlaces|undefined,
  {local,remote,automatic,legacy,disabled,description,localDescription,unread=[]}:Reading):WritebackBaseline {
  const {pending,held:before={}}=baseline;
  const request=pending && {...pending,places:pending.places??automatic};
  const seen={...remote};
  for (const field of unread) delete seen[field];
  const next=acknowledgeWrite({...baseline,pending:request},seen,description??{text:''},places,local);
  delete next.held;
  for (const field of writable) {
    const previous=before[field],sent=request?.fields.includes(field);
    const value=sent?request!.local[field]:previous?.local;
    const active=places?.[field],original=(sent?request?.places?.[field]:baseline.mappings[field])??(automatic?.[field]||undefined);
    const current=seen[field],edited=local[field],replace=value!==undefined && edited!==value;
    const moved=original!==active,disputed=previous?.conflict || previous?.place!==undefined && !baseline.mappings[field];
    // A new edit can target a previously read column. A conflict has no writable basis until both sides agree.
    if (replace && moved) {
      next.remote[field]=!disputed && original && previous?.place===active?previous?.remote:undefined;
      next.local[field]=next.remote[field]??value;
    }
    const cancelled=!disputed && next.local[field]===edited && !next.pending?.fields.includes(field);
    const inferred=active && !baseline.mappings[field];
    const old=legacy || sent && !pending?.places || inferred && !previous && !sent;
    const landed=sent && next.local[field]===value && next.remote[field]===current && !moved;
    const uncertain=!landed && old && baseline.local[field]!==baseline.remote[field];
    const edit={local:edited,...(disputed || uncertain)&&{conflict:true as const}};
    // Equal values settle a dispute in the column the source uses now. Formatting alone is neither a difference nor an edit to send.
    const agreed=current!==undefined && (current===edited ||
      field==='description' && Boolean(description && localDescription && sameDescription(localDescription,description)));
    if (disputed && agreed) {
      if (active) next.mappings[field]=active;
      settle(next,field,edited,current);
      continue;
    }
    if (moved && !replace && !cancelled) {
      if (original) next.mappings[field]=original;
      (next.held??={})[field]={...edit,place:active??'',remote:disabled?undefined:current};
      continue;
    }
    if (active) next.mappings[field]=active;
    if (cancelled || !sent && !previous && !legacy && !inferred && current!==undefined && !disabled) continue;
    const base=next.remote[field];
    if (base===privateHash) continue;
    if (agreed && base!==undefined && (comparable.has(field) || current!==base || uncertain))
      acknowledge(next,field,edited,current);
    else if (disabled || edit.conflict || current===undefined || current!==base)
      (next.held??={})[field]={...edit,remote:current,...!disabled && current!==undefined&&{conflict:true}};
  }
  return next;
}

// Only publish the reading that raised the conflict. The report never participates in resolving it.
export function refreshHeldValues(baseline:WritebackBaseline,received:Fingerprints,
  issue:Pick<Extract<SourceIssue,{availability:'available'}>,'title'|'description'|'dueDate'|'privateValues'|'unread'>) {
  for (const [field,edit] of entries(baseline.held)) {
    if (edit.remote===undefined || edit.remote!==received[field] || field==='dueDate' && issue.privateValues?.includes(field) ||
        field!=='title' && issue.unread?.includes(field)) continue;
    const shown=field==='description'?issue.description.text:issue[field]??null,value=shown && withoutSecrets(shown);
    edit.display=field==='description' && value && characterLength(value)>500?clipCharacters(value,499)+'…':value;
  }
}

export const heldEditDue=(baseline:WritebackBaseline|null,remote:Fingerprints,places:SourcePlaces|undefined,unread:readonly string[]=[])=>
  entries(baseline?.held).some(([field,edit])=>(places?.[field]??'')!==(edit.place??baseline!.mappings[field]??'') ||
    (unread.includes(field)?undefined:remote[field])!==edit.remote);

export function keepHeld(next:WritebackBaseline,known:WritebackBaseline|null):WritebackBaseline {
  if (!known?.held) return next;
  for (const field of heldFields(known)) for (const side of ['local','remote','mappings'] as const) next[side][field]=known[side][field];
  // An edit of the description that waits shows its own files, which the source has not agreed to.
  return {...next,held:known.held,...known.pending&&{pending:known.pending},...known.held.description&&{files:known.files}};
}

export function heldProblems(issue:{id:string;key:string},baseline:WritebackBaseline|null,remote:Fingerprints) {
  const row={id:issue.id,issueId:issue.id,issueKey:issue.key};
  const held=entries(baseline?.held),moved=held.filter(([,{place}])=>place!==undefined).map(([field])=>field);
  const contested=held.filter(([field,edit])=>edit.conflict ||
    (edit.place===undefined?edit.remote===undefined || remote[field]!==baseline!.remote[field]:!baseline!.mappings[field])).map(([field])=>field);
  return [...moved.length?[{...row,reason:'held-edit',warnings:moved}]:[],...contested.length?[{...row,reason:'conflict',warnings:contested}]:[]];
}
