import { markdownToDocument } from './markdown-in';
import { documentLimits, type RichDocument } from './model';
import { checkDocument, type DocumentCheck } from './validate';
import { characterLength } from './size';
import { looksLikeWiki, wikiToDocument } from './wiki';
import { importMarkdownChecklist, newImportedTaskId } from './markup-checklist';
import { nodes } from './walk';

export const markupMaxLength = documentLimits.maxText;

export function parseMarkup(source: string, syntax: 'auto' | 'markdown' | 'wiki' = 'auto'): DocumentCheck {
  if (characterLength(source) > markupMaxLength) {
    return {ok: false, problem: {code: 'DOCUMENT_TOO_LARGE', message: 'Markup is too long', path: [], limit: 'text'}};
  }
  const wiki = syntax === 'wiki' || (syntax === 'auto' && looksLikeWiki(source));
  const document = wiki ? wikiToDocument(source) : markdownToDocument(source);
  if (/^[ \t]*[-*+][ \t]+\[[ xX]\](?:[ \t]|$)/m.test(source)) importChecklists(document);
  return checkDocument(document);
}

function importChecklists(document: RichDocument) {
  const ids = new Set<string>();
  document.content = document.content.map((block) => {
    const converted = importMarkdownChecklist(block);
    if (converted === block) return block;
    for (const node of nodes(converted)) {
      if (node.type !== 'taskItem') continue;
      let id = newImportedTaskId();
      while (ids.has(id)) id = newImportedTaskId();
      ids.add(id);
      node.attrs!.localId = id;
    }
    return converted;
  });
}
