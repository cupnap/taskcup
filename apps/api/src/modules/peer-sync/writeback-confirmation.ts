import type {Fingerprints} from './sync-store';
import {shownDescription,type Shown} from './project-writeback-merge';
import type {SourceIssue,SourceMergeState,SourceReceipt,WritableField} from './project-source';
import {sameMarkup} from './writeback-losses';

type Available=Extract<SourceIssue,{availability:'available'}>;
type Reading={issue:Available;fingerprints:Fingerprints;merge?:SourceMergeState};

const stored=(text:string)=>text.replace(/\r\n?/gu,'\n').trim();

function ownDescription({issue,merge}:Reading,receipt:SourceReceipt,shown:Shown) {
  const written=receipt.description,source=merge?.source,raw=source?.text??issue.description.pairText;
  if (written && raw!==undefined) {
    if (stored(raw)===stored(written.text)) return true;
    if (!written.sent) return false;
  }
  // Without the source's own word on what it has stored, its way to write the same text is not an edit.
  if (source && written && source.markup!=='plain' && source.markup!=='verbatim') return sameMarkup(source,written.text);
  const forms=shownDescription(issue.description);
  return Boolean(shown.description?.some(form=>forms.includes(form)));
}

// The fields the source still holds as Taskcup wrote them. Any other one was changed there after the write, and is a source edit.
export function ownFields(fields:readonly WritableField[],reading:Reading,receipt:SourceReceipt,sent:Fingerprints,shown:Shown) {
  const {issue,fingerprints,merge}=reading;
  if (receipt.revision!==undefined && merge?.revision===receipt.revision) return [...fields];
  return fields.filter(field=>{
    if (field==='description') return ownDescription(reading,receipt,shown);
    const value=fingerprints[field];
    if (field==='title' && receipt.title && stored(issue.title)===stored(receipt.title.text)) return true;
    return value!==undefined && (value===sent[field] || Boolean(shown[field]?.includes(value)));
  });
}
