// Word 97-2003 documents ([MS-DOC]) built from runs: text in UTF-16 or cp1252 pieces, character and
// paragraph properties in their 512-byte pages, and a style sheet.
import {compoundFile} from './compound';

export type Run = {text:string;props?:Buffer;compressed?:boolean;modifier?:number};
type Style = {kind:1|2;parent?:number;props?:Buffer};
type Options = {styles?:readonly Style[];paragraphStyles?:readonly number[];groups?:readonly Buffer[];table?:string;noStyles?:boolean};

const sprm = (opcode:number,...operand:number[]) => {
  const head = Buffer.alloc(2);
  head.writeUInt16LE(opcode);
  return Buffer.concat([head,Buffer.from(operand)]);
};
export const vanish = (value=1) => sprm(0x083c,value);
export const removed = sprm(0x0800,1);
export const added = sprm(0x0801,1);
export const characterStyle = (index:number) => sprm(0x4a30,index & 0xff,index>>8);
export const bold = sprm(0x0835,1);
// Marks of fields are special characters; the same code without the property is an ordinary one.
export const special = sprm(0x0855,1);
export const notSpecial = sprm(0x0855,0);

const u16 = (...values:number[]) => { const out = Buffer.alloc(values.length*2); values.forEach((value,index)=>out.writeUInt16LE(value,index*2)); return out; };
const words = (values:readonly number[]) => { const out = Buffer.alloc(values.length*4); values.forEach((value,index)=>out.writeUInt32LE(value>>>0,index*4)); return out; };
const u32 = (...values:number[]) => words(values);
const even = (data:Buffer) => data.length%2 ? Buffer.concat([data,Buffer.alloc(1)]) : data;

function styleSheet(styles:readonly Style[]) {
  const header = Buffer.concat([u16(styles.length,10),Buffer.alloc(14)]);
  const entries = styles.map(({kind,parent,props=Buffer.alloc(0)})=>{
    const base = u16(0,(parent ?? 0xfff)<<4|kind,kind===1 ? 2 : 1,0,0);
    const name = Buffer.concat([u16(1),Buffer.from('S','utf16le'),u16(0)]);
    const paragraph = kind===1 ? Buffer.concat([u16(2),u16(0)]) : Buffer.alloc(0);
    const entry = Buffer.concat([base,name,paragraph,u16(props.length),even(props)]);
    return Buffer.concat([u16(entry.length),entry]);
  });
  return Buffer.concat([u16(header.length),header,...entries]);
}

// One page of runs: file positions, offsets of the properties (from the end of the page), their count.
function formatted(positions:number[],properties:(Buffer|undefined)[],entrySize:number) {
  const page = Buffer.alloc(512);
  words(positions).copy(page);
  let free = 510;
  properties.forEach((data,index)=>{
    if (!data) return;
    free -= data.length+data.length%2;
    data.copy(page,free);
    page[positions.length*4+index*entrySize] = free/2;
  });
  page[511] = properties.length;
  return page;
}

const lastOf = (values:number[]) => values[values.length-1]!;

// Paragraphs end with \r; a run may hold several. Every run is a piece of its own.
export function word97Streams(runs:readonly Run[],{styles=[{kind:1}],paragraphStyles=[],groups=[],table='1Table',noStyles=false}:Options={}) {
  const textStart = 2048;
  const pieces = runs.map(run=>Buffer.from(run.text,run.compressed ? 'latin1' : 'utf16le'));
  const starts = [textStart];
  for (const piece of pieces) starts.push(lastOf(starts)+piece.length+piece.length%2);
  const body = Buffer.concat(pieces.map(even));
  const characterPages:Buffer[] = [];
  const characterStarts:number[] = [];
  const perPage = 20;
  for (let from=0;from<runs.length;from+=perPage) {
    const part = runs.slice(from,from+perPage);
    characterStarts.push(starts[from]!);
    characterPages.push(formatted(starts.slice(from,from+part.length+1),
      part.map(({props})=>props && Buffer.concat([Buffer.from([props.length]),props])),1));
  }
  const ends:number[] = [];
  runs.forEach((run,index)=>{
    const width = run.compressed ? 1 : 2;
    for (let at=run.text.indexOf('\r');at>=0;at=run.text.indexOf('\r',at+1)) ends.push(starts[index]!+(at+1)*width);
  });
  const paragraphs = [textStart,...ends];
  if (lastOf(paragraphs)<lastOf(starts)) paragraphs.push(lastOf(starts));
  const paragraphPages:Buffer[] = [];
  const paragraphStarts:number[] = [];
  for (let from=0;from<paragraphs.length-1;from+=perPage) {
    const bounds = paragraphs.slice(from,from+perPage+1);
    paragraphStarts.push(bounds[0]!);
    paragraphPages.push(formatted(bounds,bounds.slice(1).map((_,index)=>
      Buffer.concat([Buffer.from([0,1]),u16(paragraphStyles[from+index] ?? 0)])),13));
  }
  const firstPage = Math.ceil((textStart+body.length)/512);
  const document = Buffer.alloc((firstPage+characterPages.length+paragraphPages.length)*512);
  body.copy(document,textStart);
  characterPages.forEach((page,index)=>page.copy(document,(firstPage+index)*512));
  paragraphPages.forEach((page,index)=>page.copy(document,(firstPage+characterPages.length+index)*512));

  const positions = [0];
  for (const run of runs) positions.push(lastOf(positions)+run.text.length);
  const descriptors = runs.map((run,index)=>Buffer.concat([u16(0),
    u32(run.compressed ? (starts[index]!*2)|0x40000000 : starts[index]!),u16(run.modifier ?? 0)]));
  const plc = Buffer.concat([words(positions),...descriptors]);
  const clx = Buffer.concat([...groups.map(group=>Buffer.concat([Buffer.from([1]),u16(group.length),group])),Buffer.from([2]),u32(plc.length),plc]);
  const parts = new Map<number,Buffer>([
    [1,noStyles ? Buffer.alloc(0) : styleSheet(styles)],
    [12,words([...characterStarts,lastOf(starts),...characterPages.map((_,index)=>firstPage+index)])],
    [13,words([...paragraphStarts,lastOf(starts),...paragraphPages.map((_,index)=>firstPage+characterPages.length+index)])],
    [33,clx],
  ]);
  u16(0xa5ec,0x00c1).copy(document,0);
  u16(table==='1Table' ? 0x0200 : 0).copy(document,10);
  u16(14).copy(document,32);
  u16(22).copy(document,62);
  u32(document.length,0,0,lastOf(positions)).copy(document,64);
  u16(93).copy(document,152);
  const tables:Buffer[] = [];
  let offset = 0;
  for (const [index,data] of parts) {
    u32(offset,data.length).copy(document,154+index*8);
    tables.push(data);
    offset += data.length;
  }
  return [{name:'WordDocument',data:document},{name:table,data:Buffer.concat(tables)}];
}

export const word97 = (runs:readonly Run[],options:Options={}) => compoundFile(word97Streams(runs,options));

type Piece = {start:number;length:number;modifier?:number};

// A document whose piece table is written by hand: single-byte pieces may overlap and repeat as no writer
// makes them. Positions count from the start of the body; `pages` are character pages that follow it.
export function word97Pieces(body:Buffer,pieces:readonly Piece[],{pages=[],groups=[],others=[]}:{pages?:readonly Buffer[];groups?:readonly Buffer[];
  others?:readonly {name:string;data:Buffer}[]}={}) {
  const textStart = 2048;
  const head = Buffer.from(word97Streams([{text:'x\r'}])[0]!.data.subarray(0,textStart));
  const padded = Buffer.concat([body,Buffer.alloc((512-body.length%512)%512)]);
  const document = Buffer.concat([head,padded,...pages]);
  const positions = Buffer.alloc((pieces.length+1)*4);
  const descriptors = Buffer.alloc(pieces.length*8);
  let position = 0;
  pieces.forEach(({start,length,modifier=0},index)=>{
    position += length;
    positions.writeUInt32LE(position>>>0,(index+1)*4);
    descriptors.writeUInt32LE(((textStart+start)*2|0x40000000)>>>0,index*8+2);
    descriptors.writeUInt16LE(modifier,index*8+6);
  });
  const clx = Buffer.concat([...groups.map(group=>Buffer.concat([Buffer.from([1]),u16(group.length),group])),
    Buffer.from([2]),u32(positions.length+descriptors.length),positions,descriptors]);
  const first = (textStart+padded.length)/512;
  const runs = words([...pages.map((_,index)=>textStart+index*256),textStart+pages.length*256,...pages.map((_,index)=>first+index)]);
  document.fill(0,154,154+93*8);
  u32(0,clx.length).copy(document,154+33*8);
  if (pages.length) u32(clx.length,runs.length).copy(document,154+12*8);
  return compoundFile([{name:'WordDocument',data:document},{name:'1Table',data:pages.length ? Buffer.concat([clx,runs]) : clx},...others]);
}

// A character page of 60 runs that all point at one long list of properties.
export function longPropertyPage(start:number) {
  const runs = 60;
  const list = 300;
  const page = Buffer.alloc(512);
  for (let index=0;index<=runs;index++) page.writeUInt32LE(2048+start+index*4,index*4);
  page.fill(list/2,(runs+1)*4,(runs+1)*4+runs);
  page[list] = 200;
  for (let at=list+1;at+3<=list+201;at+=3) sprm(0x0835,1).copy(page,at);
  page[511] = runs;
  return page;
}
