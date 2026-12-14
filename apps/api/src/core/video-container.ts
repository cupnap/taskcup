// MP4 brand identifiers: https://mp4ra.org/registered-types/brands
const mp4Brands = /^(isom|iso[2-9]|mp4[12]|avc1|M4[VP] |dash|cmf[cvfs]|MSNV)$/;

export const videoHeaderBytes = 4096;

function isMp4(header: Buffer, total: number, checkCompatibleBrands: boolean) {
  if (header.length < 16 || header.toString('latin1', 4, 8) !== 'ftyp') return false;
  const boxSize = header.readUInt32BE(0);
  if (boxSize < 16 || boxSize > total || (boxSize - 16) % 4 !== 0 ||
      !mp4Brands.test(header.toString('latin1', 8, 12))) return false;
  if (!checkCompatibleBrands) return true;
  if (boxSize > header.length) return false;
  for (let offset = 16; offset < boxSize; offset += 4) {
    if (!mp4Brands.test(header.toString('latin1', offset, offset + 4))) return false;
  }
  return true;
}

// EBML encodes element IDs and sizes with a length marker in the first byte.
function ebmlValue(bytes: Buffer, offset: number, maxLength: number, keepMarker: boolean) {
  const first = bytes[offset] ?? 0;
  let marker = 0x80;
  for (let length = 1; length <= maxLength; length++, marker >>= 1) {
    if (!(first & marker)) continue;
    if (length > bytes.length - offset) return;
    let value = keepMarker ? first : first & (marker - 1);
    for (let index = 1; index < length; index++) value = value * 256 + bytes[offset + index]!;
    if (keepMarker || value !== 2 ** (7 * length) - 1) return {value, next: offset + length};
    return;
  }
}

function isWebm(header: Buffer) {
  if (header.length < 8 || header.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const size = ebmlValue(header, 4, 7, false);
  if (!size || size.value > header.length - size.next) return false;
  const end = size.next + size.value;
  for (let cursor = size.next; cursor < end;) {
    const id = ebmlValue(header, cursor, 4, true);
    if (!id) return false;
    const length = ebmlValue(header, id.next, 7, false);
    if (!length || length.value > end - length.next) return false;
    cursor = length.next + length.value;
    if (id.value === 0x4282) return header.toString('latin1', length.next, cursor) === 'webm';
  }
  return false;
}

export function detectVideoType(
  header: Buffer, total: number, {checkCompatibleBrands = false}: {checkCompatibleBrands?: boolean} = {},
) {
  if (isMp4(header, total, checkCompatibleBrands)) return 'video/mp4';
  if (isWebm(header)) return 'video/webm';
}
