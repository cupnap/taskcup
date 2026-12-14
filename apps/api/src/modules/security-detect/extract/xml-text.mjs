// Text of an XML part as a reader sees it. Word, Excel, PowerPoint and ODF split one visible
// word into several runs whenever formatting, spelling marks or revision IDs change, so runs
// join without a separator; every other element ends a block, except unknown markup inside a
// paragraph, which a reader does not show as a break. Property elements (*Pr) carry no text.
import {StyleSheet,odfDefault,odfStyle,wordDefaultParagraph,wordDefaults,wordStyle} from './styles.mjs';
import {DELETED,HIDDEN,INSERTED,ViewTexts,WORD,namedViews} from './views.mjs';
import {OpenElements,attributeValues,attributes,declarations,decodeEntities,localName,off,prefixOf,rootNamespace,tokens} from './xml-tokens.mjs';

const inline = new Set([
  'r','t','ins','del','delText','instrText','delInstrText','moveFrom','moveTo','smartTag','customXml','sdt','sdtContent','sdtEndPr',
  'hyperlink','fldSimple','fldChar','fld','proofErr','bookmarkStart','bookmarkEnd','permStart','permEnd',
  'commentRangeStart','commentRangeEnd','commentReference','footnoteReference','endnoteReference','annotationRef',
  'lastRenderedPageBreak','softHyphen','dir','bdo','span','a','soft-page-break','bookmark','bookmark-start','bookmark-end',
  'reference-mark','reference-mark-start','reference-mark-end','change-start','change-end','change','meta','text-input',
]);
// Inside a paragraph only these start a new block. Floating content (text boxes, notes, comments,
// ruby text) is read apart from the paragraph it is anchored in, so it never splits the paragraph's words.
const asides = new Set(['txbxContent','text-box','note-body','annotation','rt','ruby-text']);
const blocks = new Set(['p','h','tbl','tr','tc','table','table-row','table-cell','list','list-item','section',...asides]);
// Field codes are not shown: the reader sees the field result.
const fieldCodes = new Set(['instrText','delInstrText']);
const breaks = {tab:'\t',ptab:'\t',br:'\n',cr:'\n','line-break':'\n',noBreakHyphen:'-'};

// What a reader does not see: hidden runs and spans, deleted or moved-away revisions, comments in
// the markup. What the original version did not have: inserted or moved-in revisions.
const deleted = new Set(['del','moveFrom']);
const inserted = new Set(['ins','moveTo']);
// Office keeps link targets, alternative text, tooltips, field codes and document variables in
// attributes. Their values are read as text of their own.
const textAttributes = new Set(['descr','title','tooltip','instr','Target','href','string-value','alt']);
const valueElements = new Set(['docVar','default','listEntry','statusText','helpText']);
const nameElements = new Set(['docVar','property']);
// Markup compatibility: Word skips elements of an ignorable namespace it does not know and picks
// the first mc:Choice whose namespaces it knows, else mc:Fallback.
const known = uri => !!uri && (uri.startsWith('http://schemas.microsoft.com/office/') || uri.startsWith('http://schemas.openxmlformats.org/') ||
  uri.startsWith('http://purl.oclc.org/ooxml/') || uri.startsWith('urn:oasis:names:tc:opendocument:'));

// XML parts may be UTF-16 (OPC and ODF allow it) or name another encoding in the declaration.
export function decodeXml(bytes) {
  const start = [...bytes.subarray(0,4)];
  const same = (...values) => values.every((value,index)=>start[index]===value);
  if (same(0xef,0xbb,0xbf)) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (same(0xff,0xfe)) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (same(0xfe,0xff)) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  if (same(0x3c,0x00,0x3f,0x00)) return new TextDecoder('utf-16le').decode(bytes);
  if (same(0x00,0x3c,0x00,0x3f)) return new TextDecoder('utf-16be').decode(bytes);
  const declared = /^<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(Buffer.from(bytes.subarray(0,256)).toString('latin1'));
  try {
    return new TextDecoder(declared?.[1] ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

// Layout whitespace between elements is not text, except inside text elements and ODF paragraphs.
const spacedText = new Set(['t','delText','instrText','text:p','text:h','text:span','text:a']);

const dialectOf = namespace => namespace.includes('wordprocessingml') ? 'word' :
  namespace.startsWith('urn:oasis:names:tc:opendocument:') ? 'odf' : undefined;

// ODF records changes apart from the text: deleted text sits in text:changed-region elements and
// the body keeps a text:change point where it was; inserted text lies between text:change-start and -end.
function trackedRegions(xml,context) {
  const regions = new Map();
  const at = xml.indexOf('changed-region');
  if (at<0) return regions;
  const part = xml.slice(xml.lastIndexOf('<',at));
  let region;
  for (const match of tokens(part)) {
    const [whole,,,closing,name,rest] = match;
    if (name===undefined) continue;
    const element = localName(name);
    const after = match.index+whole.length;
    if (!closing && element==='changed-region') region = {ids:attributeValues(rest,'id'),kind:'format'};
    else if (!region) continue;
    else if (!closing && (element==='deletion' || element==='insertion')) Object.assign(region,{kind:element,from:after});
    else if (closing && element==='change-info' && region.kind==='deletion') region.from = after;
    else if (closing && element==='deletion' && region.kind==='deletion') region.to = match.index;
    else if (closing && element==='changed-region') {
      const text = region.kind==='deletion' && region.to!==undefined ?
        partViews(part.slice(region.from,region.to),Infinity,{...context,regions:new Map()}).visible : '';
      for (const id of region.ids) if (!regions.has(id)) regions.set(id,{kind:region.kind,text});
      region = undefined;
    }
  }
  return regions;
}

// The hidden state of a frame follows from its own decision or its parent's, so it costs the
// same at any depth: direct formatting, then a character style, then a paragraph or container.
// Word toggles a hidden character style against a hidden paragraph style; LibreOffice does not.
function settle(frame) {
  const parent = frame.parent;
  frame.para = frame.paragraph ? frame : parent?.para;
  frame.aside = !!frame.asideRoot || !!parent?.aside;
  frame.lo = frame.direct ?? frame.style ?? frame.hide ?? parent?.lo ?? false;
  frame.word = frame.direct ?? (frame.style===undefined ? undefined : frame.style!==(frame.para?.hide===true)) ?? frame.hide ?? parent?.word ?? false;
}

function partViews(xml,limit,context) {
  const {sheet,local,dialect,decisions} = context;
  const regions = context.regions ?? trackedRegions(xml,context);
  const main = new ViewTexts();
  const aside = new ViewTexts();
  const values = [];
  const stack = new OpenElements(frame=>frame.name);
  const counts = {[DELETED]:0,[INSERTED]:0};
  const insertions = new Set();
  const namespaces = new Map();
  const ignorable = new Set();
  let size = 0;
  let pr = 0;
  const decide = key => {
    if (!decisions.has(key)) decisions.set(key,sheet.decide(key,local));
    return decisions.get(key);
  };
  const wordParagraph = id => decide(id===undefined ? wordDefaultParagraph : wordStyle(id)) ?? decide(wordDefaults);
  const odfParagraph = style => (style===undefined ? undefined : decide(odfStyle('paragraph',style))) ?? decide(odfDefault('paragraph'));
  const odfText = (style,classes) => (style===undefined ? undefined : decide(odfStyle('text',style))) ??
    classes?.split(/\s+/).filter(Boolean).map(name=>decide(odfStyle('text',name))).find(decision=>decision!==undefined);
  const mask = () => {
    const top = stack.at(-1);
    return (top?.lo ? HIDDEN : 0)|(top?.word ? WORD : 0)|(counts[DELETED] ? DELETED : 0)|(counts[INSERTED] || insertions.size ? INSERTED : 0);
  };
  const outs = () => stack.at(-1)?.aside ? aside : main;
  const push = (text,bits=mask(),into=outs()) => into.push(text,bits);
  const block = (bits=mask(),into=outs()) => into.block(bits);
  const pop = frame => {
    for (const bit of [DELETED,INSERTED]) if (frame.flags & bit) counts[bit]--;
    if (frame.pr) pr--;
    if (frame.markHidden) main.joined = true;
  };
  const flag = (frame,bit) => { frame.flags |= bit; counts[bit]++; };
  const understood = prefix => known(namespaces.get(prefix));
  for (const [,cdata,comment,closing,name,rest,text] of tokens(xml)) {
    if (size>limit) break;
    if (name!==undefined) {
      const element = localName(name);
      if (closing) {
        for (const frame of stack.close(name)) pop(frame);
        continue;
      }
      const empty = rest.endsWith('/');
      for (const [prefix,uri] of declarations(rest)) namespaces.set(prefix,uri);
      const found = rest.includes('=') ? attributes(rest) : undefined;
      if (found) {
        for (const [key,value] of found) {
          if (textAttributes.has(key) || key==='val' && valueElements.has(element) || key==='name' && nameElements.has(element)) {
            if (/\S/.test(value)) { values.push(value); size += value.length; }
          }
        }
        for (const prefix of found.get('Ignorable')?.split(/\s+/) ?? []) if (prefix) ignorable.add(prefix);
      }
      if (pr) {
        const [owner,props,paragraph] = [stack.at(-2),stack.at(-1),stack.at(-3)];
        const ofRun = props && localName(props.name)==='rPr' && owner && localName(owner.name)==='r';
        const on = !off.has(found?.get('val') ?? '');
        if (element==='vanish' && ofRun) { owner.direct = on; settle(owner); }
        if (element==='rStyle' && ofRun) { owner.style = decide(wordStyle(found?.get('val'))); settle(owner); }
        if (element==='pStyle' && props && localName(props.name)==='pPr' && owner?.paragraph) { owner.hide = wordParagraph(found?.get('val')); settle(owner); }
        if (element==='vanish' && props && localName(props.name)==='rPr' && owner && localName(owner.name)==='pPr' && paragraph?.paragraph)
          paragraph.markHidden = on;
      }
      const isPr = element.endsWith('Pr');
      if (isPr || pr) {
        if (!empty) {
          const frame = {name,flags:0,pr:isPr,parent:stack.at(-1)};
          settle(frame);
          stack.push(frame);
          if (isPr) pr++;
        }
        continue;
      }
      if (element==='change' || element==='change-start' || element==='change-end') {
        const id = found?.get('change-id');
        const region = regions.get(id);
        if (element==='change' && region?.kind==='deletion') { push(region.text,mask()|DELETED); size += region.text.length; }
        if (element==='change-start' && region?.kind!=='format') insertions.add(id);
        if (element==='change-end') insertions.delete(id);
        continue;
      }
      const outer = stack.at(-1);
      if (!empty) {
        const frame = {name,flags:0,pr:false,parent:outer};
        if (deleted.has(element)) flag(frame,DELETED);
        if (inserted.has(element)) flag(frame,INSERTED);
        const style = found?.get('style-name');
        if (element==='p' || element==='h') Object.assign(frame,{paragraph:true,hide:dialect==='odf' ? odfParagraph(style) : wordParagraph(undefined)});
        else if (element==='span' || element==='a') frame.hide = odfText(style,found?.get('class-names'));
        if (element==='tracked-changes' || fieldCodes.has(element) || ignorable.has(prefixOf(name)) && !understood(prefixOf(name))) frame.hide = true;
        if (element==='AlternateContent') frame.alternatives = {chosen:false};
        if (element==='Choice' && outer?.alternatives) {
          const requires = (found?.get('Requires') ?? '').split(/\s+/).filter(Boolean);
          if (!outer.alternatives.chosen && requires.every(understood)) outer.alternatives.chosen = true;
          else frame.hide = true;
        }
        if (element==='Fallback' && outer?.alternatives) frame.hide = outer.alternatives.chosen;
        if (asides.has(element)) frame.asideRoot = true;
        settle(frame);
        stack.push(frame);
      }
      if (breaks[element]!==undefined) push(breaks[element]);
      else if (element==='s') push(' '.repeat(Math.min(1000,Number(/\bc="(\d+)"/.exec(rest)?.[1] ?? 1))));
      else if (!inline.has(element) && (!outer?.para || blocks.has(element))) block();
    } else if (pr) {
      continue;
    } else if (text!==undefined) {
      const parent = stack.at(-1)?.name ?? '';
      if (/\S/.test(text) || spacedText.has(parent) || spacedText.has(localName(parent))) {
        push(decodeEntities(text));
        size += text.length;
      }
    } else if (cdata!==undefined) {
      push(cdata);
      size += cdata.length;
    } else if (comment!==undefined) {
      block(0,aside);
      push(comment,HIDDEN|WORD,aside);
      block(0,aside);
    }
  }
  return {...namedViews(main,aside),attributes:values.join('\n'),cut:size>limit};
}

// Every view of a part: as shown, as before tracked changes, everything the part holds, and as
// Word shows it, plus the text of its attributes. Views equal to one already listed are left out.
// Collection stops a little past the limit: the caller keeps only that much text anyway.
export function xmlViews(xml,limit=Infinity,sheet=new StyleSheet(),part='') {
  const dialect = dialectOf(rootNamespace(xml));
  const local = sheet.learn(xml,part,dialect);
  return partViews(xml,limit,{sheet,local,dialect,decisions:new Map()});
}

export function xmlText(xml,limit=Infinity) {
  const {visible,original,full,shown,attributes:values} = xmlViews(xml,limit);
  return [visible,original,full,shown,values].filter(text=>text && /\S/.test(text)).join('\n');
}
