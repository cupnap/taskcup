import {randomUUID} from 'node:crypto';
import {parseDocument} from 'htmlparser2';
import {mailTemplatePlaceholder} from '@taskcup/shared';
import {escapeMailHtml} from './messages';

const allowed = new Set(['b','blockquote','br','code','div','em','h1','h2','h3','h4','hr','i','li','ol','p','pre','s','strong','u','ul']);
const discarded = new Set(['applet','button','form','head','iframe','math','noscript','object','script','select','style','svg','template','textarea','title']);
const voidTags = new Set(['br','hr']);
type Node = ReturnType<typeof parseDocument>['children'][number];

export function mailLayoutParts(source: string, variables?: ReadonlyMap<string,string>) {
  // Mark literal template variables before HTML entity decoding. Variables in attributes
  // and discarded elements never reach the text serializer.
  const marker = 'TASKCUPTEMPLATESLOT' + randomUUID();
  const input = source.replace(mailTemplatePlaceholder, (_, name: string) => marker + name + marker);
  const parts: [string,string] = ['', ''];
  const visible: [boolean,boolean] = [false,false];
  const open: string[] = [];
  let side: 0|1 = 0;
  let tooDeep = false;
  const add = (value: string) => { parts[side] += value; };
  const addText = (value: string) => {
    if (value.trim()) visible[side] = true;
    add(escapeMailHtml(value));
  };
  const tag = (name: string) => '<' + name + '>';
  const close = (name: string) => '</' + name + '>';

  function serialize(node: Node, depth: number) {
    if (depth > 50) {
      tooDeep = true;
      return;
    }
    if (node.type === 'text') {
      const fragments = node.data.split(marker);
      addText(fragments[0]!);
      for (let index = 1; index < fragments.length; index++) {
        const name = fragments[index]!;
        if (index === fragments.length - 1 || !/^[A-Za-z][A-Za-z0-9]*$/.test(name)) {
          addText(marker + name);
          continue;
        }
        if (name === 'content') {
          add([...open].reverse().map(close).join(''));
          side = 1;
          add(open.map(tag).join(''));
        } else addText(variables?.get(name) ?? '');
        addText(fragments[++index]!);
      }
      return;
    }
    if (node.type !== 'tag' || discarded.has(node.name)) return;
    const keep = allowed.has(node.name);
    if (keep) {
      add(tag(node.name));
      if (voidTags.has(node.name)) {
        visible[side] = true;
        return;
      }
      open.push(node.name);
    }
    for (const child of node.children) serialize(child,depth+1);
    if (keep) add(close(open.pop()!));
  }

  for (const node of parseDocument(input).children) serialize(node,0);
  if (tooDeep || side === 0) return;
  return [visible[0] ? parts[0].trim() : '',visible[1] ? parts[1].trim() : ''] as const;
}
