import {DOMImplementation,type Document,type Element} from '@xmldom/xmldom';
import {SaxesParser,type SaxesTagPlain} from 'saxes';
import {ApiError} from '../../../core/errors';
import {invalidProvider} from './fields';

const limit = 8*1024*1024;
const tooLarge = () => new ApiError(413,'IMPORT_PARSE_LIMIT','An XML record exceeds the parser size limit');
const local = (tag:string) => tag.split(':').at(-1)!;
type Select = (path:readonly string[],tag:SaxesTagPlain)=>boolean;

// SAX validates the document. Only selected subtrees are materialized and each
// record has its own cap, including ignored text outside selected subtrees.
export async function* xmlRecords(source:AsyncIterable<string>,select:Select,doctype?:(declaration:string)=>void) {
  const parser = new SaxesParser({xmlns:false});
  const path:string[] = [];
  const completed:Element[] = [];
  let document:Document|undefined;
  let node:Element|undefined;
  let start = 0;
  let lastEvent = 0;
  function progress() {
    lastEvent = parser.position;
    if (node && lastEvent-start>limit) throw tooLarge();
  }
  parser.on('error',() => { throw invalidProvider(); });
  parser.on('doctype',declaration => {
    progress();
    if (!doctype) throw invalidProvider();
    doctype(declaration);
  });
  parser.on('opentag',tag => {
    progress();
    path.push(local(tag.name));
    if (path.length>48) throw invalidProvider();
    if (!node && !select(path,tag)) return;
    if (!document) {
      document = new DOMImplementation().createDocument(null,'',null);
      start = parser.position;
    }
    const child = document.createElement(local(tag.name));
    for (const [name,value] of Object.entries(tag.attributes)) child.setAttribute(name,value);
    (node ?? document).appendChild(child);
    node = child;
  });
  parser.on('closetag',() => {
    progress();
    path.pop();
    if (!node) return;
    if (node.parentNode?.nodeType===1) node = node.parentNode as Element;
    else {
      completed.push(node);
      document = undefined;
      node = undefined;
    }
  });
  function body(value:string) {
    progress();
    if (node && document) node.appendChild(document.createTextNode(value));
  }
  parser.on('text',body);
  parser.on('cdata',body);
  parser.on('comment',progress);
  parser.on('processinginstruction',progress);
  for await (const chunk of source) {
    for (let offset=0;offset<chunk.length;offset+=32*1024) {
      parser.write(chunk.slice(offset,offset+32*1024));
      if (parser.position-lastEvent>limit || node && parser.position-start>limit) throw tooLarge();
      yield* completed.splice(0);
    }
  }
  parser.close();
  yield* completed;
}
