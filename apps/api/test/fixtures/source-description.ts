import {parseMarkup,type RichDocument} from '@taskcup/shared';
import type {SourceDescription,SourceFile} from '../../src/modules/peer-sync/project-source';

// A description as source writeback receives it: the Taskcup document and the files the source holds for the issue.
export const documented=(document:RichDocument,files:ReadonlyMap<string,SourceFile>=new Map()):SourceDescription=>({document,files});
// Markdown typed into Taskcup becomes a document as the issue API parses it, checklists included.
export function described(markdown:string,files?:ReadonlyMap<string,SourceFile>) {
  const parsed=parseMarkup(markdown,'markdown');
  if (!parsed.ok) throw new Error(parsed.problem.message);
  return documented(parsed.document,files);
}
