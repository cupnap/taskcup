import { extname } from 'node:path';
import { detectVideoType, videoHeaderBytes } from '../../core/video-container';
import type { AttachmentByteSource } from './attachment-cipher';

const maxText = 2 * 1024 * 1024;
const textExtensions = new Set(['.txt', '.log', '.csv', '.tsv', '.md', '.json', '.yaml', '.yml', '.xml', '.ini']);
const images = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const previews = new Set([...images, 'application/pdf', 'video/mp4', 'video/webm', 'text/plain']);

export const rasterPreviewType = (type: string) => images.has(type);
export const attachmentPreviewType = (type: string) =>
  type === 'text/plain' ? 'text/plain; charset=utf-8' : previews.has(type) ? type : undefined;

function isText(bytes: Buffer) {
  try {
    const decoded = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    return !/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/u.test(decoded);
  } catch {
    return false;
  }
}

export async function detectAttachmentPreview(source: AttachmentByteSource, name: string) {
  const {size} = source;
  const header = await source.read(0, Math.min(size, videoHeaderBytes));
  const video = detectVideoType(header, size);
  if (video) return video;
  if (size <= maxText && textExtensions.has(extname(name).toLowerCase())) {
    const bytes = size <= header.length ? header : await source.read(0, size);
    if (isText(bytes)) return 'text/plain';
  }
  return 'application/octet-stream';
}

async function detectAttachmentContent(source: AttachmentByteSource) {
  const {size} = source;
  const data = await source.read(0, Math.min(size, 32));
  if (data.length >= 24 && data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
      data.readUInt32BE(8) === 13 && data.toString('ascii', 12, 16) === 'IHDR' &&
      data.readUInt32BE(16) > 0 && data.readUInt32BE(20) > 0)
    return {contentType: 'image/png', preview: true};
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return {contentType: 'image/jpeg', preview: true};
  if (data.length >= 13 && /^GIF8[79]a$/.test(data.toString('ascii', 0, 6)) &&
      data.readUInt16LE(6) > 0 && data.readUInt16LE(8) > 0)
    return {contentType: 'image/gif', preview: true};
  if (data.length >= 20 && data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP' && /^VP8[ LX]$/.test(data.toString('ascii', 12, 16)) &&
      data.readUInt32LE(4) + 8 <= size)
    return {contentType: 'image/webp', preview: true};
  if (data.toString('ascii', 0, 5) === '%PDF-')
    return {contentType: 'application/pdf', preview: false};
  if (['504b0304', '504b0506', '504b0708'].includes(data.subarray(0, 4).toString('hex')))
    return {contentType: 'application/zip', preview: false};
  return {contentType: 'application/octet-stream', preview: false};
}

export async function classifyAttachment(source: AttachmentByteSource, name: string) {
  const classified = await detectAttachmentContent(source);
  if (classified.contentType !== 'application/octet-stream') return classified;
  return {contentType: await detectAttachmentPreview(source, name), preview: false};
}
