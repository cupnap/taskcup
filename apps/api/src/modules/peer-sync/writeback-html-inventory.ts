import {codeText,linkAddress,MarkupInventory,type FullAddress} from '@taskcup/shared';
import {parseDocument} from 'htmlparser2';

type Dom=ReturnType<typeof parseDocument>['children'][number];
type Element=Extract<Dom,{attribs:Record<string,string>}>;

// The only elements a copy may lack: they wrap, arrange or colour the text around them, and the text itself is compared.
const harmless=new Set(['html','head','body','title','meta','link','style','script','template','div','span','p','br','wbr','font','section','article',
  'header','footer','main','aside','nav','label','thead','tbody','tfoot','colgroup','col']);
const hidden=new Set(['head','title','style','script','template']);
// Tags that mean the same have one name.
const styles=new Map([['b','strong'],['strong','strong'],['i','em'],['em','em'],['ins','u'],['u','u'],['del','s'],['strike','s'],['s','s'],['sub','sub'],['sup','sup']]);
const codes=new Set(['code','kbd','samp','tt']);
const inline=new Set([...styles.keys(),...codes,'a','span','font','img','label','wbr']);
// Attributes that change what a reader sees besides colour and size.
const telling:Record<string,string[]>={ol:['start','reversed'],li:['value'],td:['colspan','rowspan'],th:['colspan','rowspan']};
const isElement=(node:Dom):node is Element=>'attribs' in node;

// The next node to read is the last one on the stack.
function pushChildren(pending:unknown[],children:readonly Dom[]) {
  for (let index=children.length-1;index>=0;index--) pending.push(children[index]);
}

function shownText(root:Element) {
  let text='';
  const pending:Dom[]=[root];
  while (pending.length) {
    const node=pending.pop()!;
    if (node.type==='text') text+=node.data;
    else if (isElement(node)) {
      if (node.name==='br') text+='\n';
      pushChildren(pending,node.children);
    }
  }
  return text;
}

class HtmlWalk {
  readonly found=new MarkupInventory();
  private readonly lists:string[]=[];
  private readonly active=new Set<string>();

  constructor(private readonly full?:FullAddress) {}

  // Returns what to do after the children, or undefined when the children are not shown.
  enter(node:Element):(()=>void)|undefined {
    const {name,attribs}=node,{found}=this;
    if (hidden.has(name)) return;
    if (!inline.has(name)) found.space();
    const leave=()=>{if (!inline.has(name)) found.space();};
    for (const attribute of telling[name]??[]) {
      const value=attribs[attribute];
      if (value!==undefined && value!=='1') found.add(attribute+':'+value);
    }
    const style=styles.get(name) ?? (codes.has(name)?'code':undefined);
    if (style) return this.covered(this.active.has('code')?'code':style,leave);
    if (name==='a') return attribs.href?.trim()?this.covered('link:'+linkAddress(attribs.href,this.full),leave):leave;
    if (/^h[1-6]$/u.test(name) || name==='blockquote') return this.covered(name,leave);
    if (name==='pre') {
      found.add('pre:'+codeText(shownText(node)));
      return this.covered('code',leave);
    }
    if (name==='ul' || name==='ol') {
      this.lists.push(name);
      return ()=>{this.lists.pop();leave();};
    }
    if (name==='img') {
      if (attribs['data-asana-deleted']!=='true') found.picture();
    } else if (name==='li') found.add('item:'+(this.lists.at(-1)??'')+':'+this.lists.length);
    else if (!harmless.has(name) && !name.includes(':')) found.add(name);
    return leave;
  }

  private covered(kind:string,leave:()=>void) {
    if (this.active.has(kind)) return leave;
    const from=this.found.mark();
    this.active.add(kind);
    return ()=>{
      this.active.delete(kind);
      this.found.cover(kind,from);
      leave();
    };
  }

  text(data:string) {
    this.found.write(data,this.active.has('code'));
  }
}

export function htmlInventory(html:string,full?:FullAddress) {
  const walk=new HtmlWalk(full),pending:(Dom|(()=>void))[]=[];
  pushChildren(pending,parseDocument(html).children);
  while (pending.length) {
    const next=pending.pop()!;
    if (typeof next==='function') next();
    else if (next.type==='text') walk.text(next.data);
    else if (isElement(next)) {
      const leave=walk.enter(next);
      if (!leave) continue;
      pending.push(leave);
      pushChildren(pending,next.children);
    }
  }
  return walk.found;
}
