import { canonicalJson } from './canonical-json';
import type { DocMark, RichDocument } from './model';
import { nodes } from './walk';

function* structure(document: RichDocument) {
  for (const node of nodes(document)) {
    if (!['doc', 'paragraph', 'text'].includes(node.type))
      yield {type: node.type, key: canonicalJson([node.type, node.attrs ?? {}])};
    for (const mark of (node.marks ?? []) as DocMark[])
      yield {type: mark.type, key: canonicalJson(mark)};
  }
}

// A string may replace content deliberately. Warn only about structure and formatting
// that the converted document no longer contains, independent of changes to prose.
export function lostDocumentNodes(before: RichDocument, after: RichDocument): string[] {
  const remaining = new Map<string, number>();
  for (const {key} of structure(after)) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  const lost = new Set<string>();
  for (const {key, type} of structure(before)) {
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else lost.add(type);
  }
  return [...lost].sort();
}
