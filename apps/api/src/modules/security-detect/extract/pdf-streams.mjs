// Before pdf.js sees a PDF, every stream is decoded here with the shared budget. pdf.js keeps
// decoded data in array buffers outside the V8 heap limit, so a few kilobytes of deflated zeros
// in a font or content stream would otherwise grow the parser to gigabytes.
import {inflateSync} from 'node:zlib';
import {limitsExceeded} from './limits.mjs';

const streamStart = /\bstream(?:\r\n|\n|\r)/g;
const maxStreams = 100_000;

function ascii85(data) {
  const out = [];
  let group = [];
  for (const byte of data) {
    if (byte===0x7e) break;
    if (byte===0x7a && !group.length) { out.push(0,0,0,0); continue; }
    if (byte<0x21 || byte>0x75) continue;
    group.push(byte-0x21);
    if (group.length===5) {
      const value = group.reduce((sum,digit)=>sum*85+digit,0);
      for (let shift=3;shift>=0;shift--) out.push(Math.floor(value/256**shift)%256);
      group = [];
    }
  }
  if (group.length>1) {
    const padded = [...group,84,84,84,84].slice(0,5);
    const value = padded.reduce((sum,digit)=>sum*85+digit,0);
    for (let index=0;index<group.length-1;index++) out.push(Math.floor(value/256**(3-index))%256);
  }
  return Buffer.from(out);
}

function asciiHex(data) {
  const digits = Buffer.from(data).toString('latin1').replace(/>[\s\S]*$/,'').replace(/[^0-9a-f]/gi,'');
  return Buffer.from(digits.length%2 ? digits+'0' : digits,'hex');
}

function runLength(data,limit) {
  const out = [];
  for (let index=0;index<data.length;) {
    const length = data[index++];
    if (length===128) break;
    if (length<128) { for (let copy=0;copy<=length && index<data.length;copy++) out.push(data[index++]); }
    else { const byte = data[index++]; for (let copy=0;copy<257-length;copy++) out.push(byte); }
    if (out.length>limit) throw limitsExceeded();
  }
  return Buffer.from(out);
}

function lzw(data,limit,early=1) {
  const out = Buffer.alloc(Math.min(limit+1,Math.max(1024,data.length*8)));
  let output = out;
  let size = 0;
  const write = bytes => {
    if (size+bytes.length>limit) throw limitsExceeded();
    if (size+bytes.length>output.length) {
      const grown = Buffer.alloc(Math.min(limit+1,Math.max(output.length*2,size+bytes.length)));
      output.copy(grown,0,0,size);
      output = grown;
    }
    output.set(bytes,size);
    size += bytes.length;
  };
  let table = [];
  const reset = () => { table = Array.from({length:258},(_,code)=>code<256 ? Uint8Array.of(code) : null); };
  reset();
  let width = 9;
  let previous = null;
  let bits = 0;
  let buffer = 0;
  for (const byte of data) {
    buffer = (buffer<<8)|byte;
    bits += 8;
    while (bits>=width) {
      const code = (buffer>>(bits-width))&((1<<width)-1);
      bits -= width;
      if (code===256) { reset(); width = 9; previous = null; continue; }
      if (code===257) return output.subarray(0,size);
      let entry = table[code];
      if (!entry && previous && code===table.length) entry = Uint8Array.of(...previous,previous[0]);
      if (!entry) return output.subarray(0,size);
      write(entry);
      if (previous && table.length<4096) table.push(Uint8Array.of(...previous,entry[0]));
      previous = entry;
      if (table.length+early>=1<<width && width<12) width++;
    }
    buffer &= (1<<bits)-1;
  }
  return output.subarray(0,size);
}

function inflate(data,limit) {
  try {
    return inflateSync(data,{maxOutputLength:limit+1,finishFlush:2});
  } catch (error) {
    if (error?.code==='ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) throw limitsExceeded();
    return null;
  }
}

const filterNames = dictionary => {
  const found = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dictionary)?.[1] ?? '';
  return [...found.matchAll(/\/([A-Za-z0-9]+)/g)].map(match=>match[1]);
};
// A stream whose dictionary could not be read is still decoded when it starts like zlib data.
const zlibHeader = data => data.length>2 && (data[0]&0x0f)===8 && ((data[0]<<8)|data[1])%31===0;

function decode(data,filters,limit) {
  let current = data;
  for (const filter of filters) {
    if (filter==='FlateDecode' || filter==='Fl') current = inflate(current,limit);
    else if (filter==='LZWDecode' || filter==='LZW') current = lzw(current,limit);
    else if (filter==='RunLengthDecode' || filter==='RL') current = runLength(current,limit);
    else if (filter==='ASCII85Decode' || filter==='A85') current = ascii85(current);
    else if (filter==='ASCIIHexDecode' || filter==='AHx') current = asciiHex(current);
    else return null;
    if (!current) return null;
    if (current.length>limit) throw limitsExceeded();
  }
  return current;
}

// Visible text drawn by text operators, taken from the string operands themselves. A font's
// ToUnicode map decides what pdf.js reports; the codes in the stream are what a simple font draws.
function operandText(content) {
  const source = content.toString('latin1');
  if (!/\bBT\b/.test(source) || !/\bET\b/.test(source)) return '';
  const lines = [];
  let line = '';
  const flush = () => { if (line) lines.push(line); line = ''; };
  const operand = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<([0-9a-fA-F\s]*)>|\b(Td|TD|Tm|T\*|ET|BT)\b/g;
  for (const match of source.matchAll(operand)) {
    if (match[2]) { flush(); continue; }
    if (match[1]!==undefined) {
      const hex = match[1].replace(/\s/g,'');
      line += Buffer.from(hex.length%2 ? hex+'0' : hex,'hex').toString('latin1');
      continue;
    }
    line += match[0].slice(1,-1).replace(/\\(?:([0-7]{1,3})|(\r\n|\r|\n)|([\s\S]))/g,(_all,octal,newline,escaped)=>{
      if (octal) return String.fromCharCode(parseInt(octal,8)&0xff);
      if (newline) return '';
      return {n:'\n',r:'\r',t:'\t',b:'\b',f:'\f'}[escaped] ?? escaped;
    });
  }
  flush();
  return lines.map(text=>text.replace(/[^\t\x20-\x7e\xa0-\xff]+/g,' ').trim()).filter(text=>text.length>=4).join('\n');
}

export function scanStreams(bytes,budget) {
  const source = bytes.toString('latin1');
  const operands = [];
  let streams = 0;
  let images = false;
  for (const match of source.matchAll(streamStart)) {
    if (++streams>maxStreams) throw limitsExceeded();
    const start = match.index+match[0].length;
    const end = source.indexOf('endstream',start);
    if (end<0) break;
    const header = source.slice(Math.max(0,source.lastIndexOf(' obj',match.index)),match.index);
    const data = bytes.subarray(start,end);
    // Text extraction never decodes pictures; a scanned page compresses far better than any limit on ratios.
    if (/\/Subtype\s*\/Image\b/.test(header)) { images = true; continue; }
    const named = filterNames(header);
    const filters = named.length ? named : zlibHeader(data) ? ['FlateDecode'] : [];
    const decoded = filters.length ? decode(data,filters,budget.allowance()) : data;
    if (!decoded) continue;
    budget.inflate(decoded.length,data.length,false);
    operands.push(operandText(decoded));
  }
  return {text:operands.filter(Boolean).join('\n'),images};
}

export function trailingData(bytes) {
  const end = bytes.lastIndexOf('%%EOF');
  if (end<0) return Buffer.alloc(0);
  const tail = bytes.subarray(end+5);
  return tail.toString('latin1').trim() ? tail : Buffer.alloc(0);
}
