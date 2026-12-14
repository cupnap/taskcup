import { ApiError } from '../../core';

const unsafeDisplay = /[\p{Bidi_Control}\u200b\ufeff]/gu;

export function cleanAttachmentDisplayName(name: string) {
  return name.replace(unsafeDisplay, '').normalize('NFC');
}

export function attachmentName(original: string) {
  const name = cleanAttachmentDisplayName(original).trim();
  if (!name || Array.from(name).length > 255 || /[\u0000-\u001f\u007f-\u009f\p{Cs}]/u.test(name))
    throw new ApiError(400, 'INVALID_INPUT', 'Invalid attachment filename');
  return name;
}

const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;

export function safeArchiveSegment(input: string) {
  let name = cleanAttachmentDisplayName(input).replace(/[\u0000-\u001f\u007f-\u009f\ufffd<>:"/\\|?*]/gu, '_')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!name || reserved.test(name)) name = '_' + name;
  return name;
}
