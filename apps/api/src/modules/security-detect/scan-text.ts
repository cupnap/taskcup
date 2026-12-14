export type Encoding = 'utf-8'|'utf-16le'|'utf-16be';
export type Format = {format:'text';encoding:Encoding;skip:number} | {format:'document'|'image'} | {format:'unsupported'};

const images = [
  [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a],[0x89,0x50,0x4e,0x47],
  [0xff,0xd8,0xff],[0x47,0x49,0x46,0x38],[0x42,0x4d],[0x49,0x49,0x2a,0x00],[0x4d,0x4d,0x00,0x2a],
];
const startsWith = (sample:Uint8Array,bytes:readonly number[]) => bytes.every((byte,index)=>sample[index]===byte);

// Text tolerates a few stray control bytes: a NUL or a binary header in front must not hide the rest.
function looksText(sample:Uint8Array):boolean {
  if (!sample.length) return false;
  let controls = 0;
  for (const byte of sample) if (byte<9 || byte>13 && byte<32 && byte!==27 || byte===0x7f) controls++;
  return controls*50<=sample.length;
}

function wideText(sample:Uint8Array):Encoding|null {
  if (sample.length<16) return null;
  let even = 0;
  let odd = 0;
  for (let index=0;index+1<sample.length;index+=2) {
    if (sample[index]===0) even++;
    if (sample[index+1]===0) odd++;
  }
  const pairs = Math.floor(sample.length/2);
  if (odd>=pairs*0.4 && even<=pairs*0.05) return 'utf-16le';
  if (even>=pairs*0.4 && odd<=pairs*0.05) return 'utf-16be';
  return null;
}

function textAfterSignature(sample:Uint8Array,offset:number):boolean {
  const body = sample.subarray(offset);
  if (!body.length || !looksText(body)) return false;
  try {
    // The sample may end in the middle of a character.
    return !!new TextDecoder('utf-8',{fatal:true}).decode(body,{stream:true}).trim();
  } catch {
    return false;
  }
}

const documentSignatures = [[0x50,0x4b,0x03,0x04],[0x50,0x4b,0x05,0x06],[0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]];

// Files are classified by their bytes, not by their names: keys, env files and scripts rarely carry a text extension.
export function sniff(sample:Uint8Array):Format {
  if (startsWith(sample,[0xef,0xbb,0xbf])) return {format:'text',encoding:'utf-8',skip:3};
  if (startsWith(sample,[0xff,0xfe])) return {format:'text',encoding:'utf-16le',skip:2};
  if (startsWith(sample,[0xfe,0xff])) return {format:'text',encoding:'utf-16be',skip:2};
  if (/^%PDF-[12]\.[0-9][\r\n]/.test(Buffer.from(sample.subarray(0,9)).toString('latin1')) ||
    documentSignatures.some(bytes=>startsWith(sample,bytes))) return {format:'document'};
  const magic = images.find(bytes=>startsWith(sample,bytes));
  if (magic) {
    if (!textAfterSignature(sample,magic.length)) return {format:'image'};
    const skip = magic.every(byte=>byte>=0x20 && byte<0x7f) ? 0 : magic.length;
    return {format:'text',encoding:'utf-8',skip};
  }
  if (startsWith(sample,[0x52,0x49,0x46,0x46]) && Buffer.from(sample.subarray(8,12)).toString('latin1')==='WEBP' &&
    !textAfterSignature(sample,0)) return {format:'image'};
  const wide = wideText(sample);
  if (wide) return {format:'text',encoding:wide,skip:0};
  return looksText(sample) ? {format:'text',encoding:'utf-8',skip:0} : {format:'unsupported'};
}

// The text of an upload whose document header did not lead to a readable document: after the
// header line, or after the signature when there is no line break.
export function textAfterPrefix(sample:Uint8Array):{encoding:Encoding;skip:number}|null {
  const newline = sample.findIndex(byte=>byte===0x0a || byte===0x0d);
  const starts = newline>=0 && newline<1024 ? [newline+(sample[newline]===0x0d && sample[newline+1]===0x0a ? 2 : 1)] : [];
  for (const start of [...starts,4,8]) {
    const kind = sniff(sample.subarray(start));
    if (kind.format==='text') return {encoding:kind.encoding,skip:start+kind.skip};
  }
  return null;
}

// A slice never splits a character, so each piece decodes on its own after a restart.
export function characterBoundary(bytes:Buffer,encoding:Encoding,final:boolean) {
  if (final) return bytes.length;
  if (encoding!=='utf-8') return bytes.length-(bytes.length%2);
  for (let back=1;back<=Math.min(3,bytes.length);back++) {
    const byte = bytes[bytes.length-back]!;
    if ((byte&0xc0)===0x80) continue;
    if (byte<0x80) return bytes.length;
    const width = byte>=0xf0 ? 4 : byte>=0xe0 ? 3 : 2;
    return width>back ? bytes.length-back : bytes.length;
  }
  return bytes.length;
}
