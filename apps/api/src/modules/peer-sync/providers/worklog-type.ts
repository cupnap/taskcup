import {checkDocument,documentToText,plainTextDocument,worklogSchema,type RichDocument} from '@taskcup/shared';
import type {SourceText} from '../project-source';

const separators=/[\s\p{Cc}\p{Cs}]+/gu;

// Taskcup logs time without a type, so the type opens the comment, where the time log shows it.
export function typedWorklog(type:string|null|undefined,body:SourceText):SourceText {
  const name=type?.replace(separators,' ').trim();
  if (!name) return body;
  const document:RichDocument={type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:name,marks:[{type:'strong'}]}]},
    ...(body.document??plainTextDocument(body.text)).content]};
  const text=documentToText(document);
  if (!checkDocument(document).ok || !worklogSchema.shape.comment.safeParse(text).success)
    return {...body,warnings:[...new Set([...body.warnings,'document-limit'])]};
  return {...body,text,document};
}
