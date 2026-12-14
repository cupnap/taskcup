// Office 97-2003 documents are compound files (MS-CFB): a FAT file system inside one file.
// The directory tells whether the document is encrypted; Word text is read as its reader sees it, and
// the bytes of every document are read as printable runs.
import {printableRuns} from './bytes.mjs';
import {limitsExceeded} from './limits.mjs';
import {wordViews} from './word97.mjs';

const signature = [0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1];
const [endOfChain,noStream] = [0xfffffffe,0xffffffff];
const maxSector = 0xfffffffa;
const peekBytes = 65536;

class Malformed extends Error {}

// Every small stream needs the mini stream: one that cannot be read is not read again for each of them.
function once(read) {
  let value;
  let failure;
  return () => {
    if (failure) throw failure;
    try {
      return value ??= read();
    } catch (error) {
      failure = error;
      throw error;
    }
  };
}

function compoundFile(bytes) {
  if (bytes.length<512 || !signature.every((byte,index)=>bytes[index]===byte)) throw new Malformed();
  const shift = bytes.readUInt16LE(30);
  const miniShift = bytes.readUInt16LE(32);
  if (shift!==9 && shift!==12 || miniShift!==6) throw new Malformed();
  const size = 1<<shift;
  const sectors = Math.ceil((bytes.length-size)/size);
  const sectorAt = id => {
    if (id>=sectors) throw new Malformed();
    return bytes.subarray((id+1)*size,(id+2)*size);
  };
  const fatSectors = [];
  for (let index=0;index<109 && fatSectors.length<bytes.readUInt32LE(44);index++) fatSectors.push(bytes.readUInt32LE(76+index*4));
  for (let next=bytes.readUInt32LE(68),hops=0;next<=maxSector && fatSectors.length<bytes.readUInt32LE(44);hops++) {
    if (hops>sectors) throw new Malformed();
    const difat = sectorAt(next);
    for (let offset=0;offset+4<size && fatSectors.length<bytes.readUInt32LE(44);offset+=4) fatSectors.push(difat.readUInt32LE(offset));
    next = difat.readUInt32LE(size-4);
  }
  const fat = id => {
    const per = size/4;
    const sector = fatSectors[Math.floor(id/per)];
    if (sector===undefined) throw new Malformed();
    return sectorAt(sector).readUInt32LE(id%per*4);
  };
  const miniSectors = sectors*(size>>miniShift);
  // A chain longer than the file has a loop.
  const chain = (start,next,limit,read,maxHops=sectors) => {
    const parts = [];
    let length = 0;
    for (let id=start,hops=0;id<=maxSector && length<limit;id=next(id),hops++) {
      if (hops>maxHops) throw new Malformed();
      const part = read(id);
      parts.push(part);
      length += part.length;
    }
    return Buffer.concat(parts).subarray(0,limit);
  };
  // Streams of a well-formed file share no sectors: a look at each and one full reading stay within
  // twice its size, however many directory entries point at the same chain.
  let quota = bytes.length*2+peekBytes;
  const counted = get => id => {
    const part = get(id);
    quota -= part.length;
    if (quota<0) throw limitsExceeded();
    return part;
  };
  const entries = [];
  const links = new Map();
  const directory = chain(bytes.readUInt32LE(48),fat,sectors*size,sectorAt);
  for (let offset=0;offset+128<=directory.length;offset+=128) {
    const entry = directory.subarray(offset,offset+128);
    links.set(offset/128,[68,72,76].map(at=>entry.readUInt32LE(at)));
    const type = entry[66];
    if (type!==1 && type!==2 && type!==5) continue;
    const nameLength = Math.min(64,entry.readUInt16LE(64));
    entries.push({id:offset/128,name:entry.subarray(0,Math.max(0,nameLength-2)).toString('utf16le'),type,start:entry.readUInt32LE(116),
      size:entry.readUInt32LE(120)});
  }
  // The storage each entry belongs to: its children are a tree of siblings.
  const storages = new Map();
  for (const {id,type} of entries) {
    if (type===2) continue;
    const pending = [links.get(id)[2]];
    for (let child=pending.pop();child!==undefined;child=pending.pop()) {
      if (storages.has(child) || !links.has(child)) continue;
      storages.set(child,id);
      pending.push(...links.get(child).slice(0,2));
    }
  }
  const root = entries.find(entry=>entry.type===5);
  const cutoff = bytes.readUInt32LE(56);
  const miniTable = once(()=>chain(bytes.readUInt32LE(60),fat,bytes.readUInt32LE(64)*size,sectorAt));
  const miniStream = once(()=>root ? chain(root.start,fat,root.size,sectorAt) : Buffer.alloc(0));
  const miniFat = id => {
    const table = miniTable();
    if (id*4+4>table.length) throw new Malformed();
    return table.readUInt32LE(id*4);
  };
  const miniSector = id => {
    const stream = miniStream();
    const from = id*(1<<miniShift);
    if (from>=stream.length) throw new Malformed();
    return stream.subarray(from,from+(1<<miniShift));
  };
  // Streams are found by name in every storage: an embedded document keeps its own WordDocument or
  // Package stream, and a decoy storage must not stand in for the document's own.
  const named = new Map();
  const beside = new Map();
  const list = (map,key) => { if (!map.has(key)) map.set(key,[]); return map.get(key); };
  const inStorage = (entry,name) => storages.get(entry.id)+':'+name.toLowerCase();
  for (const entry of entries) {
    if (entry.type!==2) continue;
    list(named,entry.name.toLowerCase()).push(entry);
    list(beside,inStorage(entry,entry.name)).push(entry);
  }
  const streams = name => named.get(name.toLowerCase()) ?? [];
  const read = (entry,limit=bytes.length) => {
    if (entry.start===endOfChain || entry.start===noStream) return Buffer.alloc(0);
    const wanted = Math.min(entry.size,limit);
    return entry.size<cutoff ? chain(entry.start,miniFat,wanted,counted(miniSector),miniSectors) :
      chain(entry.start,fat,wanted,counted(sectorAt));
  };
  return {
    has:name => streams(name).length>0,
    streams,
    read,
    beside:(entry,name) => beside.get(inStorage(entry,name)) ?? [],
  };
}

// A stream that cannot be read leaves the others readable.
function attempt(read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof Malformed || error instanceof RangeError) return undefined;
    throw error;
  }
}
const someStream = (file,name,limit,test) => file.streams(name).some(entry=>{
  const stream = attempt(()=>file.read(entry,limit));
  return !!stream && !!attempt(()=>test(stream));
});

// Word: fEncrypted in the FIB at the start of the WordDocument stream.
const wordBase = fib => fib.length>=12 && fib.readUInt16LE(0)===0xa5ec;
const wordEncrypted = file => someStream(file,'WordDocument',32,fib=>wordBase(fib) && !!(fib.readUInt16LE(10) & 0x0100));

// Word 97 and later: the FIB names the table stream that stands beside the document in its storage.
function* wordTexts(file,limit,meter) {
  for (const entry of file.streams('WordDocument')) {
    const fib = attempt(()=>file.read(entry,32));
    if (!fib || !wordBase(fib) || fib.readUInt16LE(2)<0x00c1) continue;
    const named = fib.readUInt16LE(10) & 0x0200 ? '1Table' : '0Table';
    for (const table of file.beside(entry,named)) {
      const views = attempt(()=>{
        const document = file.read(entry);
        return wordViews(document,file.read(table),limit(document.length),meter);
      });
      if (views) yield views;
    }
  }
}

// Excel: a FILEPASS record in the workbook globals, before their EOF.
function workbookEncrypted(stream) {
  for (let offset=0,records=0;offset+4<=stream.length && records<256;records++) {
    const type = stream.readUInt16LE(offset);
    if (type===0x002f) return true;
    if (type===0x000a) return false;
    offset += 4+stream.readUInt16LE(offset+2);
  }
  return false;
}

// PowerPoint: the Current User atom names an encrypted document; such files carry an EncryptedSummary stream.
const presentationEncrypted = file => file.has('EncryptedSummary') ||
  someStream(file,'Current User',16,user=>user.length>=16 && user.readUInt32LE(12)===0xf3d1c4df);

// "Protect with password" in Office 2007+ stores the whole package as an EncryptedPackage stream next to EncryptionInfo.
const packageStreams = ['EncryptionInfo','EncryptedPackage'].map(name=>Buffer.from(name,'utf16le'));
const packageEncrypted = file => file.has('EncryptionInfo') && file.has('EncryptedPackage');

// An OLE object wraps a file in an Ole10Native stream: total size, type, label, source path,
// a temporary path and then the file itself.
function nativeData(stream) {
  try {
    let offset = 6;
    for (let strings=0;strings<2;strings++) offset = stream.indexOf(0,offset)+1;
    if (offset<=0) return undefined;
    offset += 4;
    offset += 4+stream.readUInt32LE(offset);
    const size = stream.readUInt32LE(offset);
    return stream.subarray(offset+4,offset+4+size);
  } catch {
    return undefined;
  }
}

const encryptedFile = file => packageEncrypted(file) || wordEncrypted(file) ||
  ['Workbook','Book'].some(name=>someStream(file,name,peekBytes,workbookEncrypted)) || presentationEncrypted(file);

const embeddedStreams = [['Package'],['\x01Ole10Native',nativeData],['CONTENTS']];
function* embeddedFiles(file) {
  for (const [name,unwrap=stream=>stream] of embeddedStreams) for (const entry of file.streams(name)) {
    const part = attempt(()=>unwrap(file.read(entry)));
    if (part?.length) yield part;
  }
}

// Embedded files (OOXML packages, PDF, other documents) are read like the outer one.
export async function compound({output,budget},bytes,nested) {
  const file = attempt(()=>compoundFile(bytes));
  const encrypted = packageStreams.every(name=>bytes.includes(name)) || !!file && encryptedFile(file);
  if (encrypted) output.mark('encrypted');
  output.section(printableRuns(bytes));
  if (!file) return;
  // Pieces of a well-formed document do not repeat its text.
  const room = size => Math.min(output.maxBeside-output.besideBytes,Math.max(output.maxText,size));
  if (!encrypted) for (const {texts,cut} of wordTexts(file,room,budget.meter(bytes.length))) output.beside(texts,cut);
  for (const part of embeddedFiles(file)) {
    budget.part();
    await nested(part);
  }
}
