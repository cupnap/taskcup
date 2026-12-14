// Parts of a container are judged by their bytes, not by their names: a renamed env file or
// an archive saved as an image is still read.
const signatures = [
  ['pdf',[0x25,0x50,0x44,0x46,0x2d]],
  ['zip',[0x50,0x4b,0x03,0x04]],
  ['zip',[0x50,0x4b,0x05,0x06]],
  ['cfb',[0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]],
  ['media',[0x89,0x50,0x4e,0x47]],
  ['media',[0xff,0xd8,0xff]],
  ['media',[0x47,0x49,0x46,0x38]],
  ['media',[0x42,0x4d]],
  ['media',[0x49,0x49,0x2a,0x00]],
  ['media',[0x4d,0x4d,0x00,0x2a]],
  ['media',[0xd7,0xcd,0xc6,0x9a]],
  ['media',[0x01,0x00,0x09,0x00]],
  ['media',[0x00,0x01,0x00,0x00]],
  ['media',[0x4f,0x54,0x54,0x4f]],
  ['media',[0x77,0x4f,0x46,0x46]],
  ['media',[0x77,0x4f,0x46,0x32]],
  ['media',[0x74,0x74,0x63,0x66]],
  ['media',[0x49,0x44,0x33]],
  ['media',[0x1a,0x45,0xdf,0xa3]],
];
const startsWith = (bytes,prefix,offset=0) => prefix.every((byte,index)=>bytes[offset+index]===byte);
const ascii = (bytes,from,to) => Buffer.from(bytes.subarray(from,to)).toString('latin1');

function signature(bytes) {
  const found = signatures.find(([,prefix])=>startsWith(bytes,prefix));
  if (found) return {kind:found[0],length:found[1].length};
  if (ascii(bytes,0,4)==='RIFF' || ascii(bytes,4,8)==='ftyp') return {kind:'media',length:12};
  if (startsWith(bytes,[0x01,0x00,0x00,0x00]) && ascii(bytes,40,44)===' EMF') return {kind:'media',length:44};
  return null;
}

function utf16(sample) {
  if (sample.length<8) return null;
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

// Text tolerates a few stray control bytes; a NUL byte here and there must not hide the rest.
function mostlyText(sample) {
  if (!sample.length) return false;
  let controls = 0;
  for (const byte of sample) if (byte<9 || byte>13 && byte<32 && byte!==27 || byte===0x7f) controls++;
  return controls*50<=sample.length;
}

export function textEncoding(bytes) {
  if (startsWith(bytes,[0xef,0xbb,0xbf])) return {encoding:'utf-8',skip:3};
  if (startsWith(bytes,[0xff,0xfe])) return {encoding:'utf-16le',skip:2};
  if (startsWith(bytes,[0xfe,0xff])) return {encoding:'utf-16be',skip:2};
  const sample = bytes.subarray(0,65536);
  const wide = utf16(sample);
  if (wide) return {encoding:wide,skip:0};
  return mostlyText(sample) ? {encoding:'utf-8',skip:0} : null;
}

// Pictures, fonts and media inside a document are not read for text; image recognition does not see them.
export const isMedia = bytes => signature(bytes)?.kind==='media';

export function classify(bytes) {
  const found = signature(bytes);
  if (found?.kind==='media' && textEncoding(bytes.subarray(found.length))) return 'text';
  if (found) return found.kind;
  return textEncoding(bytes) ? 'text' : 'binary';
}

export function decodeText(bytes) {
  const {encoding,skip} = textEncoding(bytes) ?? {encoding:'utf-8',skip:0};
  return new TextDecoder(encoding).decode(bytes.subarray(skip));
}

// Printable runs of a binary part, in single-byte and UTF-16LE form, like `strings`.
export function printableRuns(bytes,minimum=6) {
  const runs = [];
  let start = -1;
  for (let index=0;index<=bytes.length;index++) {
    const byte = bytes[index];
    const printable = byte!==undefined && (byte>=0x20 && byte<0x7f || byte===9);
    if (printable && start<0) start = index;
    if (!printable && start>=0) {
      if (index-start>=minimum) runs.push(ascii(bytes,start,index));
      start = -1;
    }
  }
  for (const offset of [0,1]) {
    let run = '';
    for (let index=offset;index+1<bytes.length;index+=2) {
      const low = bytes[index];
      if (bytes[index+1]===0 && (low>=0x20 && low<0x7f || low===9)) { run += String.fromCharCode(low); continue; }
      if (run.length>=minimum) runs.push(run);
      run = '';
    }
    if (run.length>=minimum) runs.push(run);
  }
  return runs.join('\n');
}
