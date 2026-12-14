import {crc32,deflateRawSync} from 'node:zlib';

type Entry = {name:string;data:Buffer|string;declaredSize?:number};

// Builds ZIP archives (deflate) for document extraction tests, including archives whose
// headers understate the inflated size.
export function zip(entries:readonly Entry[]) {
  const locals:Buffer[] = [];
  const central:Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data,'utf8');
    const packed = deflateRawSync(data);
    const name = Buffer.from(entry.name,'utf8');
    const size = entry.declaredSize ?? data.length;
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0); local.writeUInt16LE(20,4); local.writeUInt16LE(0x0800,6); local.writeUInt16LE(8,8);
    local.writeUInt32LE(checksum,14); local.writeUInt32LE(packed.length,18); local.writeUInt32LE(size,22); local.writeUInt16LE(name.length,26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50,0); header.writeUInt16LE(20,4); header.writeUInt16LE(20,6); header.writeUInt16LE(0x0800,8);
    header.writeUInt16LE(8,10); header.writeUInt32LE(checksum,16); header.writeUInt32LE(packed.length,20); header.writeUInt32LE(size,24);
    header.writeUInt16LE(name.length,28); header.writeUInt32LE(offset,42);
    locals.push(local,name,packed);
    central.push(header,name);
    offset += local.length+name.length+packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0); end.writeUInt16LE(entries.length,8); end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,directory,end]);
}

export function pdf(text:string) {
  return pdfPages([text]);
}

// A PDF with one line of Helvetica text on each page.
export function pdfPages(pages:readonly string[]) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  const kids = [];
  for (const page of pages) {
    const id = objects.length+1;
    kids.push(id+' 0 R');
    const escaped = page.replace(/[\\()]/g,match=>'\\'+match);
    const stream = 'BT /F1 12 Tf 72 720 Td ('+escaped+') Tj ET';
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents '+(id+1)+' 0 R /Resources << /Font << /F1 3 0 R >> >> >>',
      '<< /Length '+Buffer.byteLength(stream,'latin1')+' >>\nstream\n'+stream+'\nendstream',
    );
  }
  objects[1] = '<< /Type /Pages /Kids ['+kids.join(' ')+'] /Count '+pages.length+' >>';
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object,index)=>{
    // All fields are encoded as single-byte PDF text.
    const offset = body.length;
    body += (index+1)+' 0 obj\n'+object+'\nendobj\n';
    return offset;
  });
  const xref = body.length;
  body += 'xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n'+offsets.map(offset=>String(offset).padStart(10,'0')+' 00000 n \n').join('');
  body += 'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return Buffer.from(body,'latin1');
}
