function supportedDimensions(width: number, height: number) {
  return width > 0 && width <= 1024 && height > 0 && height <= 1024;
}

function validPng(bytes: Buffer) {
  return bytes.length >= 45 && bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    bytes.readUInt32BE(8) === 13 && bytes.toString('ascii',12,16) === 'IHDR' &&
    bytes.readUInt32BE(bytes.length-12) === 0 && bytes.toString('ascii', bytes.length-8, bytes.length-4) === 'IEND' &&
    supportedDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

function validJpeg(bytes: Buffer) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length-2) !== 0xffd9)
    return false;
  let position = 2;
  while (position + 4 <= bytes.length && bytes[position] === 0xff) {
    while (bytes[position] === 0xff) position++;
    if (position + 3 > bytes.length) return false;
    const marker = bytes[position++]!;
    const length = bytes.readUInt16BE(position);
    if (length < 2 || position + length > bytes.length || marker === 0xda) return false;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker)) {
      return length >= 8 && supportedDimensions(bytes.readUInt16BE(position+5), bytes.readUInt16BE(position+3));
    }
    position += length;
  }
  return false;
}

function validWebp(bytes: Buffer) {
  if (bytes.length < 25 || bytes.toString('ascii',0,4) !== 'RIFF' ||
      bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii',8,12) !== 'WEBP')
    return false;
  const type = bytes.toString('ascii',12,16);
  const chunkSize = bytes.readUInt32LE(16);
  if (20 + chunkSize > bytes.length) return false;
  if (type === 'VP8X' && chunkSize === 10) {
    return supportedDimensions(bytes.readUIntLE(24,3)+1, bytes.readUIntLE(27,3)+1);
  }
  if (type === 'VP8L' && chunkSize >= 5 && bytes[20] === 0x2f) {
    const dimensions = bytes.readUInt32LE(21);
    return supportedDimensions((dimensions & 0x3fff)+1, ((dimensions >>> 14) & 0x3fff)+1);
  }
  return type === 'VP8 ' && chunkSize >= 10 && bytes.readUIntBE(23,3) === 0x9d012a &&
    supportedDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
}

export function validRaster(asset: string | null) {
  if (!asset) return true;
  const [media, data] = asset.split(',');
  const bytes = Buffer.from(data!, 'base64');
  if (bytes.toString('base64') !== data) return false;
  if (media === 'data:image/png;base64') return validPng(bytes);
  if (media === 'data:image/jpeg;base64') return validJpeg(bytes);
  return validWebp(bytes);
}
