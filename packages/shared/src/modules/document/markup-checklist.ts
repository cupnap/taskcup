import type { DocBlock, DocInline, DocListItem, DocTaskItem, DocTaskList } from './model';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

export function newImportedTaskId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(21));
  return Array.from(bytes, (byte) => alphabet[byte & 63]).join('');
}

const marker = /^\[([ xX])\](?:[ \t]+|$)/;

function taskItem(item: DocListItem): (DocTaskItem | DocTaskList)[] | null {
  const [first, ...rest] = item.content;
  if (first?.type !== 'paragraph') return null;
  const [head, ...tail] = first.content ?? [];
  const found = head?.type === 'text' ? marker.exec(head.text) : null;
  if (!found || head?.type !== 'text') return null;
  const nested = rest.map((block) => block.type === 'bulletList' ? taskList(block.content) : null);
  if (nested.some((list) => !list)) return null;
  const remainder = head.text.slice(found[0].length);
  const content: DocInline[] = [...(remainder ? [{...head, text: remainder}] : []), ...tail];
  const task: DocTaskItem = {type: 'taskItem', attrs: {localId: '', state: found[1] === ' ' ? 'TODO' : 'DONE'}, ...(content.length ? {content} : {})};
  return [task, ...(nested as DocTaskList[])];
}

function taskList(items: DocListItem[]): DocTaskList | null {
  const content: (DocTaskItem | DocTaskList)[] = [];
  for (const item of items) {
    const converted = taskItem(item);
    if (!converted) return null;
    content.push(...converted);
  }
  return {type: 'taskList', content};
}

export function importMarkdownChecklist(block: DocBlock) {
  return block.type === 'bulletList' ? taskList(block.content) ?? block : block;
}
