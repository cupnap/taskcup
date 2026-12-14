import type { RichDocument } from './model';
import { nodes, type AnyNode } from './walk';

function withoutPalette(node: AnyNode): AnyNode {
  const clean = node.content ? {...node, content: node.content.map(withoutPalette)} : {...node};
  if ((node.type === 'panel' || node.type === 'status') && node.attrs?.palette !== undefined) {
    const {palette: _, ...attrs} = node.attrs;
    clean.attrs = attrs;
  }
  return clean;
}

export function documentToAdf(document: RichDocument): RichDocument {
  for (const node of nodes(document)) {
    if ((node.type === 'panel' || node.type === 'status') && node.attrs?.palette !== undefined)
      return withoutPalette(document as AnyNode) as RichDocument;
  }
  return document;
}
