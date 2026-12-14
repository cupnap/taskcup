// Compound files (MS-CFB, version 3) as Word, Excel and PowerPoint 97-2003 write them: streams under
// 4096 bytes live in the mini stream, larger ones in their own sector chains.
type Stream = {name:string;data:Buffer};

const sector = 512;
const mini = 64;
const cutoff = 4096;
const [free,end,fatMark] = [0xffffffff,0xfffffffe,0xfffffffd];

const pad = (data:Buffer,size:number) => Buffer.concat([data,Buffer.alloc((size-data.length%size)%size)]);

function directoryEntry(name:string,type:number,start:number,size:number,child=free,right=free) {
  const entry = Buffer.alloc(128);
  const encoded = Buffer.from(name+'\0','utf16le');
  encoded.copy(entry,0);
  entry.writeUInt16LE(encoded.length,64);
  entry[66] = type;
  entry[67] = 1;
  entry.writeUInt32LE(free,68);
  entry.writeUInt32LE(right,72);
  entry.writeUInt32LE(child,76);
  entry.writeUInt32LE(start,116);
  entry.writeUInt32LE(size,120);
  return entry;
}

export function compoundFile(streams:readonly Stream[]) {
  const small = streams.filter(stream=>stream.data.length<cutoff);
  const large = streams.filter(stream=>stream.data.length>=cutoff);
  const miniFat:number[] = [];
  const miniStarts = new Map<Stream,number>();
  for (const stream of small) {
    const count = Math.max(1,Math.ceil(stream.data.length/mini));
    miniStarts.set(stream,miniFat.length);
    for (let index=0;index<count;index++) miniFat.push(index+1<count ? miniFat.length+1 : end);
  }
  const miniStream = Buffer.concat(small.map(stream=>pad(stream.data.length ? stream.data : Buffer.alloc(1),mini)));
  const directorySectors = Math.ceil((streams.length+1)*128/sector);
  const miniFatSectors = miniFat.length ? Math.ceil(miniFat.length*4/sector) : 0;
  const miniStreamSectors = Math.ceil(miniStream.length/sector);
  const largeSectors = large.map(stream=>Math.ceil(stream.data.length/sector));
  const body = directorySectors+miniFatSectors+miniStreamSectors+largeSectors.reduce((sum,count)=>sum+count,0);
  let fatSectors = 1;
  while (fatSectors*sector/4<fatSectors+body) fatSectors++;
  const fat:number[] = Array(fatSectors).fill(fatMark);
  const chain = (count:number) => {
    const start = fat.length;
    for (let index=0;index<count;index++) fat.push(index+1<count ? fat.length+1 : end);
    return count ? start : end;
  };
  const directoryStart = chain(directorySectors);
  const miniFatStart = chain(miniFatSectors);
  const miniStreamStart = chain(miniStreamSectors);
  const largeStarts = largeSectors.map(chain);
  while (fat.length%(sector/4)) fat.push(free);

  const header = Buffer.alloc(sector);
  Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]).copy(header);
  header.writeUInt16LE(0x003e,24); header.writeUInt16LE(3,26); header.writeUInt16LE(0xfffe,28);
  header.writeUInt16LE(9,30); header.writeUInt16LE(6,32);
  header.writeUInt32LE(fatSectors,44); header.writeUInt32LE(directoryStart,48); header.writeUInt32LE(cutoff,56);
  header.writeUInt32LE(miniFatSectors ? miniFatStart : end,60); header.writeUInt32LE(miniFatSectors,64);
  header.writeUInt32LE(end,68); header.writeUInt32LE(0,72);
  for (let index=0;index<109;index++) header.writeUInt32LE(index<fatSectors ? index : free,76+index*4);

  const entries = [directoryEntry('Root Entry',5,miniStream.length ? miniStreamStart : end,miniStream.length,streams.length ? 1 : free)];
  streams.forEach((stream,index)=>{
    const right = index+1<streams.length ? index+2 : free;
    const start = stream.data.length<cutoff ? miniStarts.get(stream)! : largeStarts[large.indexOf(stream)]!;
    entries.push(directoryEntry(stream.name,2,start,stream.data.length,free,right));
  });
  const words = (values:number[]) => {
    const buffer = Buffer.alloc(values.length*4);
    values.forEach((value,index)=>buffer.writeUInt32LE(value,index*4));
    return buffer;
  };
  return Buffer.concat([
    header,
    words(fat),
    pad(Buffer.concat(entries),sector),
    miniFatSectors ? pad(words(miniFat),sector) : Buffer.alloc(0),
    pad(miniStream,sector),
    ...large.map(stream=>pad(stream.data,sector)),
  ]);
}

// FIB of a Word 97 document: the base is all a reader needs to tell an encrypted one.
export function wordDocument(encrypted:boolean,size=1536) {
  const stream = Buffer.alloc(size,0x20);
  Buffer.alloc(32).copy(stream);
  stream.writeUInt16LE(0xa5ec,0); stream.writeUInt16LE(0x00c1,2); stream.writeUInt16LE(0x0419,6);
  stream.writeUInt16LE(0x0200|(encrypted ? 0x0100 : 0),10); stream.writeUInt16LE(0x00bf,12);
  return stream;
}

const record = (type:number,data:Buffer) => {
  const head = Buffer.alloc(4);
  head.writeUInt16LE(type,0); head.writeUInt16LE(data.length,2);
  return Buffer.concat([head,data]);
};

// Excel 97 workbook globals: BOF, then optional records, then the rest of the workbook.
export function workbook(records:[number,Buffer][],rest=Buffer.alloc(1024,0x41)) {
  const bof = Buffer.alloc(16);
  bof.writeUInt16LE(0x0600,0); bof.writeUInt16LE(0x0005,2);
  return Buffer.concat([record(0x0809,bof),...records.map(([type,data])=>record(type,data)),rest]);
}
export const filePass = Buffer.concat([Buffer.from([0x01,0x00,0x04,0x00,0x02,0x00]),Buffer.alloc(48,0x5c)]);

// PowerPoint's Current User stream: the header token tells whether the presentation is encrypted.
export function currentUser(encrypted:boolean) {
  const atom = Buffer.alloc(44);
  atom.writeUInt16LE(0x0000,0); atom.writeUInt16LE(0x0ff6,2); atom.writeUInt32LE(36,4);
  atom.writeUInt32LE(0x14,8); atom.writeUInt32LE(encrypted ? 0xf3d1c4df : 0xe391c05f,12);
  atom.writeUInt32LE(0x2000,16); atom.writeUInt16LE(5,20); atom.writeUInt16LE(0x03f4,22); atom[24] = 3;
  Buffer.from('Irina','latin1').copy(atom,28);
  return atom;
}

// Many directory entries of one name that all point at the same chain of sectors.
export function sharedStreams(name:string,count:number,data:Buffer,others:readonly Stream[]=[]) {
  const file = compoundFile([...others,{name,data},...Array.from({length:count-1},()=>({name,data:Buffer.alloc(0)}))]);
  const first = (file.readUInt32LE(48)+1)*sector+(others.length+1)*128;
  for (let index=1;index<count;index++) {
    file.writeUInt32LE(file.readUInt32LE(first+116),first+index*128+116);
    file.writeUInt32LE(data.length,first+index*128+120);
  }
  return file;
}

// Small streams in a mini stream whose chain of sectors never ends.
export function endlessMiniStream(count:number,others:readonly Stream[]=[]) {
  const file = compoundFile([...others,...Array.from({length:count},(_,index)=>({name:'CONTENTS',data:Buffer.from('small stream '+index)}))]);
  const root = (file.readUInt32LE(48)+1)*sector;
  const start = file.readUInt32LE(root+116);
  file.writeUInt32LE(0x7fffffff,root+120);
  let last = start;
  for (let next=last;next<0xfffffffa;next=file.readUInt32LE(sector+next*4)) last = next;
  file.writeUInt32LE(start,sector+last*4);
  return file;
}
