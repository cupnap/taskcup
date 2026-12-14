// Text of a Word 97-2003 document ([MS-DOC]) as its reader sees it: the piece table says where the text
// is, character and paragraph properties (with the style sheet) say what is hidden, inserted or deleted.
// Offsets come from the file itself: a part that cannot be read leaves its properties out, not the text.
import {DELETED,HIDDEN,INSERTED,ViewTexts,WORD,namedViews} from './views.mjs';

const page = 512;
const [fibClx,fibStyles,fibCharacterRuns,fibParagraphRuns] = [33,1,12,13];
const sprm = {deleted:0x0800,inserted:0x0801,vanish:0x083c,special:0x0855,plain:0x2a33,characterStyle:0x4a30};
const [tableDefinition,changeTabs] = [0xd608,0xc615];
const chunk = 131_072;
const maxChain = 256;
const noStyle = 0xfff;
// Text a change of view is read with: as much as one piece of a long text shares with the next when it is checked.
const around = 4096;
// What looking up properties or handling a control character costs, against one character of text.
const [lookupSteps,markSteps] = [8,8];

const optional = read => {
  try { return read(); } catch (error) { if (error instanceof RangeError) return undefined; throw error; }
};

// Single property modifiers: an opcode names the property and the size of its operand.
function* modifiers(bytes) {
  for (let offset=0;offset+2<=bytes.length;) {
    const opcode = bytes.readUInt16LE(offset);
    offset += 2;
    const kind = opcode>>13;
    let size = [1,1,2,4,2,2,0,3][kind];
    if (kind===6) {
      if (opcode===tableDefinition) size = offset+2<=bytes.length ? bytes.readUInt16LE(offset)+1 : bytes.length;
      else if (opcode===changeTabs && bytes[offset]===255) return;
      else size = 1+(bytes[offset] ?? 0);
    }
    if (offset+size>bytes.length) return;
    yield [opcode,bytes.subarray(offset,offset+size)];
    offset += size;
  }
}

// Toggle operands: off, on, as the style says, opposite of the style.
const toggle = value => value===0 ? false : value===1 ? true : value===0x80 ? 'style' : value===0x81 ? 'opposite' : undefined;

function characterProperties(bytes,found={}) {
  for (const [opcode,operand] of modifiers(bytes)) {
    if (opcode===sprm.vanish) found.vanish = toggle(operand[0]);
    else if (opcode===sprm.deleted) found.deleted = operand[0]!==0;
    else if (opcode===sprm.inserted) found.inserted = operand[0]!==0;
    else if (opcode===sprm.special) found.special = operand[0]!==0;
    else if (opcode===sprm.characterStyle) found.style = operand.readUInt16LE(0);
    else if (opcode===sprm.plain) found.vanish = undefined;
  }
  return found;
}

// A piece may change one property of its text in two bytes: the low byte of the opcode plus 0x20
// for toggles, fixed codes for revision marks.
function pieceProperties(prm,groups) {
  if (prm & 1) return groups[prm>>1];
  const [code,value] = [prm>>1 & 0x7f,prm>>8];
  const opcode = code===0x41 ? sprm.deleted : code===0x42 ? sprm.inserted : code===0x5c ? sprm.vanish :
    code===0x75 ? sprm.special : undefined;
  return opcode && Buffer.from([opcode & 0xff,opcode>>8,value]);
}

// Properties by file position: a sorted table of 512-byte pages, each a sorted list of runs.
// Only the run asked for is read, whatever else its page holds.
class Runs {
  constructor(document,table,read) {
    this.document = document;
    this.table = table;
    this.count = Math.floor((table.length-4)/8);
    this.read = read;
  }

  // The run at a file position and where it ends.
  at(position) {
    const index = lastAtOrBefore(this.count,at=>this.table.readUInt32LE(at*4),position);
    if (index<0) return undefined;
    const number = this.table.readUInt32LE((this.count+1)*4+index*4) & 0x3fffff;
    const bytes = this.document.subarray(number*page,(number+1)*page);
    const count = bytes[page-1];
    if (bytes.length<page || (count+1)*4>page) return undefined;
    const run = lastAtOrBefore(count,at=>bytes.readUInt32LE(at*4),position);
    if (run<0) return undefined;
    const end = bytes.readUInt32LE(run*4+4);
    return position<end ? {end,...optional(()=>this.read(bytes,count,run))} : undefined;
  }
}

function lastAtOrBefore(count,valueAt,wanted) {
  let [low,high] = [0,count];
  while (low<high) {
    const middle = (low+high)>>1;
    if (valueAt(middle)<=wanted) low = middle+1; else high = middle;
  }
  return low-1;
}

function characterRun(bytes,count,index) {
  const offset = bytes[(count+1)*4+index]*2;
  if (!offset) return {};
  const properties = bytes.subarray(offset+1,offset+1+bytes[offset]);
  return characterProperties(properties,{size:properties.length});
}

function paragraphRun(bytes,count,index) {
  const offset = bytes[(count+1)*4+index*13]*2;
  if (!offset) return {paragraphStyle:0};
  return {paragraphStyle:bytes.readUInt16LE(bytes[offset] ? offset+1 : offset+2)};
}

// Whether a style hides its text: its own property or that of the style it is based on.
class Styles {
  #styles = [];
  #hidden = new Map();

  constructor(bytes) {
    const header = 2+bytes.readUInt16LE(0);
    const count = bytes.readUInt16LE(2);
    const base = bytes.readUInt16LE(4);
    for (let offset=header,index=0;index<count && offset+2<=bytes.length;index++) {
      const size = bytes.readUInt16LE(offset);
      this.#styles.push(optional(()=>this.#style(bytes.subarray(offset+2,offset+2+size),base)));
      offset += 2+size;
    }
  }

  #style(bytes,base) {
    if (bytes.length<base) return undefined;
    const kind = bytes.readUInt16LE(2) & 0xf;
    const parent = bytes.readUInt16LE(2)>>4;
    let offset = base+2+bytes.readUInt16LE(base)*2+2;
    const properties = () => {
      const size = bytes.readUInt16LE(offset);
      const found = bytes.subarray(offset+2,offset+2+size);
      offset += 2+size+size%2;
      return found;
    };
    if (kind===1) properties();
    return {parent,vanish:kind===1 || kind===2 ? optional(()=>characterProperties(properties()).vanish) : undefined};
  }

  hidden(index) {
    if (this.#hidden.has(index)) return this.#hidden.get(index);
    let opposite = false;
    let result;
    for (let at=index,hops=0;at!==noStyle && hops<maxChain;hops++) {
      const style = this.#styles[at];
      if (!style) break;
      if (typeof style.vanish==='boolean') { result = style.vanish; break; }
      if (style.vanish==='opposite') opposite = !opposite;
      at = style.parent;
    }
    if (opposite) result = !result;
    this.#hidden.set(index,result);
    return result;
  }
}

function fields(document) {
  const words = document.readUInt16LE(32);
  const longs = 34+words*2;
  const start = longs+2+document.readUInt16LE(longs)*4+2;
  const count = Math.min(document.readUInt16LE(start-2),Math.floor((document.length-start)/8));
  return (table,index) => {
    if (index>=count) return Buffer.alloc(0);
    const offset = document.readUInt32LE(start+index*8);
    return table.subarray(offset,offset+document.readUInt32LE(start+index*8+4));
  };
}

function pieces(clx) {
  const groups = [];
  let offset = 0;
  while (clx[offset]===1) {
    const size = clx.readUInt16LE(offset+1);
    groups.push(clx.subarray(offset+3,offset+3+size));
    offset += 3+size;
  }
  if (clx[offset]!==2) return [];
  const table = clx.subarray(offset+5,offset+5+clx.readUInt32LE(offset+1));
  const count = Math.floor((table.length-4)/12);
  return Array.from({length:Math.max(0,count)},(_,index)=>{
    const entry = (count+1)*4+index*8;
    const position = table.readUInt32LE(entry+2);
    const compressed = !!(position & 0x40000000);
    return {length:table.readUInt32LE(index*4+4)-table.readUInt32LE(index*4),compressed,
      start:compressed ? (position & 0x3fffffff)>>>1 : position & 0x3fffffff,modifier:pieceProperties(table.readUInt16LE(entry+6),groups)};
  });
}

const latin = new TextDecoder('windows-1252');
const wide = new TextDecoder('utf-16le');
// Marks of fields, notes, pictures and breaks; every other control character shows nothing.
const special = /[\x00-\x08\x0b-\x1f]/g;
const shownAs = {'\x0b':'\n','\x0e':'\n','\x1e':'-'};
// The begin, separator and end of a field: only characters marked as special.
const fieldMarks = new Set(['\x13','\x14','\x15']);
const paragraphEnds = new Set(['\x07','\x0c','\r']);

// Every run of text with one set of properties, in document order.
function* textRuns(document,table,fib,meter) {
  const part = index => fib(table,index);
  const characters = new Runs(document,part(fibCharacterRuns),characterRun);
  const paragraphs = new Runs(document,part(fibParagraphRuns),paragraphRun);
  for (const piece of optional(()=>pieces(part(fibClx))) ?? []) {
    const width = piece.compressed ? 1 : 2;
    const end = Math.min(document.length,piece.start+Math.max(0,piece.length)*width);
    for (let position=piece.start;position+width<=end && !meter.over;) {
      const run = optional(()=>characters.at(position));
      const room = Math.floor(Math.min(end-position,chunk,run ? run.end-position : chunk)/width)*width;
      const stop = position+Math.max(width,room);
      meter.spend(lookupSteps+(run?.size ?? 0)+(piece.modifier?.length ?? 0)+(stop-position)/width);
      const properties = piece.modifier ? characterProperties(piece.modifier,{...run}) : run ?? {};
      yield {text:(piece.compressed ? latin : wide).decode(document.subarray(position,stop)),width,position,properties,paragraphs};
      position = stop;
    }
  }
}

const revision = ({deleted,inserted}) => (deleted ? DELETED : 0)|(inserted ? INSERTED : 0);

// Views of the document, collected a little past the limit or until its steps are spent: `cut` tells of text left out.
// A text that names a paragraph style settles at its paragraph mark, so runs wait for it.
export function wordViews(document,table,limit,meter) {
  const fib = optional(()=>fields(document));
  if (!fib) return undefined;
  const styles = optional(()=>new Styles(fib(table,fibStyles)));
  const views = new ViewTexts(around);
  const codes = [];
  let openCodes = 0;
  const endCode = () => { if (codes.pop()) openCodes--; };
  let waiting = [];
  let length = 0;
  const settle = paragraphStyle => {
    const paragraph = paragraphStyle===undefined ? undefined : styles?.hidden(paragraphStyle);
    for (const {text,properties,code} of waiting) {
      const style = properties.style===undefined ? undefined : styles?.hidden(properties.style);
      const direct = typeof properties.vanish==='boolean' ? properties.vanish :
        properties.vanish==='opposite' ? !(style ?? paragraph ?? false) : undefined;
      const lo = direct ?? style ?? paragraph ?? false;
      const word = direct ?? (style===undefined ? undefined : style!==(paragraph===true)) ?? paragraph ?? false;
      views.push(text,(lo || code ? HIDDEN : 0)|(word || code ? WORD : 0)|revision(properties));
    }
    waiting = [];
  };
  for (const {text,width,position,properties,paragraphs} of textRuns(document,table,fib,meter)) {
    if (length>limit) break;
    const keep = part => {
      if (!part) return;
      waiting.push({text:part,properties,code:openCodes>0});
      length += part.length;
    };
    let from = 0;
    for (const match of text.matchAll(special)) {
      keep(text.slice(from,match.index));
      from = match.index+1;
      const [mark] = match;
      meter.spend(markSteps);
      if (fieldMarks.has(mark)) {
        if (!properties.special) continue;
        if (mark!=='\x13') endCode();
        if (mark==='\x13') openCodes++;
        if (mark!=='\x15') codes.push(mark==='\x13');
      } else if (paragraphEnds.has(mark)) {
        meter.spend(lookupSteps);
        settle(optional(()=>paragraphs.at(position+match.index*width))?.paragraphStyle);
        views.joined = properties.vanish===true;
        views.block(revision(properties));
      } else keep(shownAs[mark]);
    }
    keep(text.slice(from));
  }
  settle(undefined);
  return {texts:Object.values(namedViews(views)),cut:length>limit || meter.over};
}
