import {markdownInventory,type MarkupInventory,type RichDocument} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {SourceFailure,type SourceDescription,type SourceMarkup,type SourceText} from './project-source';
import type {WritebackBaseline} from './project-writeback-merge';
import {asanaNotes} from './providers/asana-rich-text';
import {documentToTextile} from './providers/redmine-textile';
import {sourceDocument,sourceHtml,sourceMarkdown,sourcePlainText} from './providers/writeback-text';
import {writebackDescription} from './writeback-description';
import {htmlInventory} from './writeback-html-inventory';
import {textileInventory} from './writeback-textile-inventory';
import {wordsLost} from './writeback-visible-text';
import {documentFiles} from './description-references';

const fileLost='description:unmapped-file',markupLost='description:source-markup';
const incomplete=/^(?:document-limit|invalid-document|unknown-node:.*|unsupported-format:.*)$/u;
const sameText=(left:string,right:string)=>left.replace(/\s+/gu,' ').trim()===right.replace(/\s+/gu,' ').trim();
// Each file has an address here, so only what the Taskcup document does not hold is missing from the result.
const heldFile='https://files.invalid/file',heldLink='link:'+heldFile;
const held=()=>heldFile;

// A link to a file Taskcup holds gets the source's own address when the description is written, so it is not missing.
function missingKinds(source:MarkupInventory,copy:MarkupInventory) {
  let files=copy.parts.get(heldLink)??0;
  return source.missingIn(copy).filter(kind=>{
    if (!kind.startsWith('link:')) return true;
    const lacking=source.parts.get(kind)!-(copy.parts.get(kind)??0);
    if (lacking>files) return true;
    files-=lacking;
    return false;
  });
}

const isFile=(kind:string)=>/^(?:image|html:img)$/u.test(kind);

// Asana text embeds no file by an address, so a copy with one is not written at all.
function asanaCopy(copy:SourceDescription) {
  try {return asanaNotes(copy);}
  catch (error) {
    if (error instanceof SourceFailure && error.detail===fileLost) return;
    throw error;
  }
}

// The kinds of words, links, pictures and elements the source text has more of than a description written there would. The words are
// looked for twice: by the inventory, and without any parser the description was read with.
function missing({markup,text,address}:SourceMarkup,copy:SourceDescription):string[] {
  const compared=(written:string,inventory:(text:string)=>MarkupInventory)=>[...missingKinds(inventory(text),inventory(written)),
    ...wordsLost(markup,text,written)?['text']:[]];
  const html=(written:string)=>compared(written,source=>htmlInventory(source,address));
  const markdown=()=>compared(sourceMarkdown(copy,held),source=>markdownInventory(source,address));
  const textile=()=>compared(documentToTextile(sourceDocument(copy,held).document,held),textileInventory);
  switch (markup) {
    case 'markdown':return markdown();
    case 'textile':return textile();
    // The words of the two formats differ in list numbers alone, so only the markup is compared twice.
    case 'markdown-or-textile':return [...markdown(),...textile().filter(kind=>kind!=='text')];
    case 'html':return html(sourceHtml(copy,held));
    case 'asana': {
      const notes=asanaCopy(copy);
      return notes===undefined?['image']:html(notes);
    }
    case 'verbatim':return sameText(text,sourceMarkdown(copy,held))?[]:['text'];
    case 'plain':return sameText(text,sourcePlainText(copy))?[]:['text'];
  }
}

// The source text goes into the Taskcup document and back into the format of the source. Every word, link, picture and element it had
// must be there again; only the wrappers each inventory names may go. What the description being sent has as well stays too, except
// pictures: one is not a replacement for another.
export function lostMarkup(source:SourceMarkup,copy:SourceDescription,sent?:SourceDescription):string[] {
  const lost=missing(source,copy),absent=sent && lost.some(kind=>!isFile(kind))?new Set(missing(source,sent)):undefined;
  return [...new Set(lost.filter(kind=>isFile(kind) || !absent || absent.has(kind)).map(kind=>isFile(kind)?fileLost:markupLost))];
}

// Whether two texts in the markup of the source show the same words, links, pictures and elements.
export function sameMarkup({markup,text,address}:SourceMarkup,other:string) {
  const inventories=markup==='textile'?[textileInventory]:markup==='markdown-or-textile'?[markdownInventory,textileInventory]:
    [(source:string)=>markup==='markdown'?markdownInventory(source,address):htmlInventory(source,address)];
  return !wordsLost(markup,text,other) && !wordsLost(markup,other,text) && inventories.every(inventory=>{
    const left=inventory(text),right=inventory(other);
    return !left.missingIn(right).length && !right.missingIn(left).length;
  });
}

// Files the source description shows and Taskcup never did: they arrived after the two sides last agreed on the description,
// so their absence in Taskcup is not a deletion.
export function unseenFiles(source:RichDocument|undefined,local:RichDocument|null|undefined,agreed:readonly string[]|undefined) {
  const known=new Set([...documentFiles(local),...agreed??[]]);
  return documentFiles(source).filter(id=>!known.has(id));
}

type Pair={siteId:string;binding:string;local:RichDocument|null;baseline:WritebackBaseline;
  // The source shows what Taskcup wrote, which is richer than any copy read back from it: what the description sent now has as well
  // is not lost. Untouched: nobody changed the source text since, not even where no copy shows it.
  own?:{sent:SourceDescription;untouched:boolean}};

// Taskcup replaces the whole description of the source, so a picture, a file or markup that its own copy could not hold
// would disappear there. Names what would be lost if Taskcup wrote the source description back unchanged.
export async function lostByWriting(client:Pick<PoolClient,'query'>,pair:Pair,remote:SourceText,source:SourceMarkup|undefined) {
  const lost=unseenFiles(remote.document,pair.local,pair.baseline.files).length?[fileLost]:[];
  if (remote.warnings.some(code=>incomplete.test(code))) lost.push(markupLost);
  if (source) {
    const document=source.document??remote.document??null;
    lost.push(...lostMarkup(source,await writebackDescription(client,pair.siteId,pair.binding,{description:remote.text,document,plain:false}),pair.own?.sent));
  }
  return [...new Set(lost)].filter(detail=>!pair.own?.untouched || detail===fileLost);
}
