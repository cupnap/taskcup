import { documentLimits } from './model';

const unsafe = /[\s\u0000-\u001f\u007f-\u009f­؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￸\p{Cs}]/u;
const schemes = new Set(['http:', 'https:', 'mailto:']);

export function safeHref(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.length > documentLimits.maxHref || unsafe.test(value) || value.includes('\\')) return null;
  if (value.startsWith('#')) return value;
  if (value.startsWith('/')) {
    if (value.startsWith('//')) return null;
    try {
      const base = 'https://taskcup.invalid';
      const url = new URL(value, base);
      const path = url.pathname + url.search + url.hash;
      return url.origin === base && !path.startsWith('//') ? path : null;
    } catch {
      return null;
    }
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!schemes.has(url.protocol) || url.username || url.password) return null;
  if (url.protocol !== 'mailto:' && !url.hostname) return null;
  if (url.protocol === 'mailto:' && !url.pathname.includes('@')) return null;
  return url.href.length > documentLimits.maxHref ? null : url.href;
}
