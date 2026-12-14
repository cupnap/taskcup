import { documentVersion, type RichDocument } from './model';

export function plainTextDocument(text: string): RichDocument {
  return {
    type: 'doc', version: documentVersion,
    content: text ? text.replace(/\r\n?/g, '\n').split('\n').map((line) => ({
      type: 'paragraph', ...(line && {content: [{type: 'text', text: line}]}),
    })) : [],
  };
}
