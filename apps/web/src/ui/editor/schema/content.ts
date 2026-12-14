const nested = ['paragraph', 'bulletList', 'orderedList', 'taskList', 'codeBlock', 'mediaSingle'];
const rich = [...nested, 'heading', 'blockquote', 'horizontalRule', 'panel'];
const any = (names: string[]) => '(' + names.join(' | ') + ')';

export const content = {
  listItem: 'paragraph ' + any(nested) + '*',
  taskItem: 'paragraph taskList?',
  taskList: 'taskItem+',
  blockquote: any([...nested, 'heading']) + '+',
  panel: any([...nested, 'heading', 'blockquote', 'horizontalRule']) + '+',
  expand: any([...rich, 'table']) + '+',
  nestedExpand: any(rich) + '+',
  tableCell: any([...rich, 'nestedExpand']) + '+',
} as const;
