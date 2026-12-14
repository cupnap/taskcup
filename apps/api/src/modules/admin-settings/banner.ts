import type {SiteBanner} from '@taskcup/shared';
import {parseDocument} from 'htmlparser2';
import {ApiError} from '../../core';

const allowed = new Set(['a','b','blockquote','br','code','em','i','li','ol','p','s','strong','u','ul']);
const discard = new Set(['head','iframe','math','noscript','object','script','style','svg','template','textarea','title']);
type Node = ReturnType<typeof parseDocument>['children'][number];

function escape(value: string) {
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}

function safeLink(value: string | undefined) {
  if (!value || /[\s\\\x00-\x1f\x7f\p{Cs}]/u.test(value)) return;
  if (/^\/(?!\/)/.test(value)) return value;
  try {
    const url = new URL(value);
    if (/^https?:\/\//i.test(value) && !url.username && !url.password) return value;
    if (url.protocol === 'mailto:' && /^[^@]+@[^@?#]+$/u.test(url.pathname)) return value;
  } catch {
    return;
  }
}

function serialize(node: Node, depth: number, text: string[]): string {
  if (depth > 50) throw new ApiError(400,'INVALID_INPUT','Announcement markup is nested too deeply');
  if (node.type === 'text') {
    const value = node.data.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cs}]/gu,'');
    text.push(value);
    return escape(value);
  }
  if (node.type !== 'tag' || discard.has(node.name)) return '';
  if (node.name === 'br') return '<br>';
  const content = node.children.map(child => serialize(child,depth+1,text)).join('');
  if (!allowed.has(node.name)) return content;
  const href = node.name === 'a' ? safeLink(node.attribs.href) : undefined;
  const title = node.attribs.title?.replace(/[\x00-\x1f\x7f\p{Cs}]/gu,'');
  const attrs = (href ? ' href="'+escape(href)+'"' : '') + (title ? ' title="'+escape(title)+'"' : '');
  return '<'+node.name+attrs+'>'+content+'</'+node.name+'>';
}

export function prepareBanner(banner: SiteBanner): SiteBanner {
  if (banner.format !== 'html') return banner;
  const text: string[] = [];
  const message = parseDocument(banner.message).children.map(node => serialize(node,0,text)).join('').trim();
  if (!text.join('').trim() || message.length > 4000)
    throw new ApiError(400,'INVALID_INPUT','Provide visible announcement text within the markup limit');
  return {...banner,message};
}
