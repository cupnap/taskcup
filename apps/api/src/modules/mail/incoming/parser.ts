import { parseDocument } from 'htmlparser2';
import { simpleParser, type AddressObject, type ParsedMail as Mime } from 'mailparser';

export const maxRawMailBytes = 40 * 1024 * 1024;
const maxHeaders = 64 * 1024;
const maxTextBody = 2 * 1024 * 1024;
const boundedHeaders = Buffer.from('\n\n');
const crlfHeaders = Buffer.from('\r\n\r\n');

export class IncomingMailError extends Error {
  constructor(readonly code: 'MAIL_TOO_LARGE'|'MAIL_MALFORMED') { super(code); }
}

function headerEnd(source: Buffer) {
  const head = source.subarray(0, maxHeaders + 4);
  const crlf = head.indexOf(crlfHeaders);
  const lf = head.indexOf(boundedHeaders);
  if (crlf < 0) return lf;
  return lf < 0 ? crlf : Math.min(crlf, lf);
}

const quoteGroups = ['gmail_quote', 'gmail_quote_container', 'gmail_attr', 'moz-cite-prefix',
  'yahoo_quoted', 'protonmail_quote', 'yandex-quote'];
const signatures = ['moz-signature', 'gmail_signature', 'AppleMailSignature', 'signature'];
const invisibleTags = new Set(['head', 'style', 'script', 'iframe', 'template', 'svg', 'object', 'audio', 'video']);
const blocks = new Set(['article', 'br', 'div', 'li', 'p', 'section', 'tr', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const singleLinePosition = /^\s*(?:On\s.{1,440}\swrote|.{1,440}\s(?:написал(?:а|и)?|пишет|писал(?:а|и)?))\s*:\s*$/iu;
const digestSeparator = /^\s*(?:[-_]{2,}\s*(?:Original Message|Forwarded Message|Исходное сообщение|Оригинальное сообщение|Пересылаемое сообщение)\s*[-_]*|Begin forwarded message:|Начало переадресованного сообщения:)\s*$/iu;
const deviceSignature = /^\s*(?:Sent from my\s+(?:iPhone|iPad|Android|mobile device)|Get Outlook for\s+(?:iOS|Android)|Отправлено (?:с|из)\s+(?:iPhone|iPad|Android|Outlook|Яндекс[ .-]?Почты)|С уважением,|Best regards,)\s*$/iu;
const quoted = /^\s*>/;
const senderLine = /^\s*(?:From|От):\s*\S/iu;
const metadataLine = /^\s*(?:Sent|Date|To|Cc|Subject|Отправлено|Дата|Кому|Копия|Тема):\s*\S/iu;
const yandexAttribution = /^\s*\d{1,2}\.\d{1,2}\.\d{2,4},?\s+\d{1,2}:\d{2},?.{1,390}<[^<>]{3,254}>\s*:\s*$/u;

function htmlText(input: string) {
  const root = parseDocument(input);
  const parts: string[] = [];
  type Node = (typeof root.children)[number];
  const stack: (Node | '\n')[] = root.children.slice().reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node === '\n') {
      parts.push(node);
      continue;
    }
    if (node.type === 'text') {
      parts.push(node.data.replace(/[\t\r\n ]+/g, ' ').replace(/\u00a0/g, ' '));
      continue;
    }
    if (node.type !== 'tag' || invisibleTags.has(node.name) || node.attribs.hidden !== undefined) continue;
    const classes = (node.attribs.class ?? '').split(/\s+/u);
    const id = node.attribs.id ?? '';
    if (/(?:^|_)(?:divRplyFwdMsg|appendonsend)$/i.test(id)) break;
    if (id === 'ms-outlook-mobile-signature') continue;
    if (node.name === 'blockquote' || node.name === 'img' || quoteGroups.some(name => classes.includes(name)) ||
      signatures.some(name => classes.includes(name)) || /^__SIG_/i.test(node.attribs['data-marker'] ?? '')) continue;
    if (blocks.has(node.name)) {
      if (!parts.at(-1)?.endsWith('\n')) parts.push('\n');
      stack.push('\n');
    }
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return parts.join('').replace(/[\t ]*\n[\t ]*/g, '\n').replace(/\n{3,}/g, '\n\n');
}

function clean(input: string) {
  return input.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cs}]/gu, '');
}

function trimReply(text: string) {
  const lines = clean(text).split('\n');
  const reply: string[] = [];
  let hasText = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*--\s*$/u.test(line) || deviceSignature.test(line) || digestSeparator.test(line)) break;
    if (senderLine.test(line) && lines.slice(i + 1, i + 6).filter(value => metadataLine.test(value)).length >= 2) break;
    const firstQuote = quoted.test(line);
    let quoteEnd = -1;
    if (!firstQuote && line.length <= 440 && /\S/u.test(line)) {
      let joined = line.trim();
      for (let j = i; j <= i + 2 && joined.length <= 440; j++) {
        if ((singleLinePosition.test(joined) || yandexAttribution.test(joined)) &&
          (quoted.test(lines[j + 1] ?? '') || !lines[j + 1]?.trim() || /^\s*On\s/u.test(joined))) {
          quoteEnd = j;
          break;
        }
        const next = lines[j + 1]?.trim();
        if (!next || quoted.test(next)) break;
        joined += ' ' + next;
      }
    }
    if (firstQuote || quoteEnd >= i) {
      if (hasText) break;
      i = Math.max(i, quoteEnd);
      while (i + 1 < lines.length && (quoted.test(lines[i + 1]!) || !lines[i + 1]?.trim())) i++;
      continue;
    }
    reply.push(line);
    hasText ||= !!line.trim();
  }
  return reply.join('\n').trim();
}

function addresses(value: AddressObject | AddressObject[] | undefined) {
  return [value].flat(2).flatMap(item => item?.value ?? [])
    .flatMap(item => item.address ? [item.address] : item.group?.flatMap(member => member.address ?? []) ?? []);
}

function headers(mime: Mime, key: string) {
  return mime.headerLines.filter(item => item.key === key).map(item =>
    item.line.slice(item.line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim(),
  );
}

const messageIdPattern = /^<[^<>\x00-\x20@]{1,400}@[^<>\x00-\x20@]{1,255}>$/u;
function identifier(value?: string) {
  if (!value) return null;
  const id = value.startsWith('<') ? value : '<' + value + '>';
  return messageIdPattern.test(id) ? id : null;
}

function filename(value: string | undefined, index: number) {
  const file = clean(value ?? '').replaceAll('\\', '/').split('/').at(-1)?.replace(/[\n\t]/g, '').trim() ?? '';
  return file && file !== '..' && file !== '.' ? Array.from(file).slice(0, 255).join('') : 'attachment-' + (index + 1);
}

export async function parseIncomingMail(source: Buffer) {
  if (source.length > maxRawMailBytes) throw new IncomingMailError('MAIL_TOO_LARGE');
  if (headerEnd(source) <= 0) throw new IncomingMailError('MAIL_MALFORMED');
  const mime = await simpleParser(source, {
    skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, keepDeliveryStatus: true, checksumAlgo: 'sha256',
  }).catch(() => { throw new IncomingMailError('MAIL_MALFORMED'); });
  const from = addresses(mime.from);
  const replies = headers(mime, 'in-reply-to').flatMap(header => header.match(/<[^<>]+>/g) ?? [header]);
  const references = typeof mime.references === 'string' ? [mime.references] : mime.references ?? [];
  const plain = mime.text?.trim() ? mime.text : undefined;
  const html = !plain && mime.html ? mime.html : undefined;
  if ((plain?.length ?? html?.length ?? 0) > maxTextBody) throw new IncomingMailError('MAIL_TOO_LARGE');
  const text = trimReply(plain ?? (html ? htmlText(html) : ''));
  const deliveryReport = headers(mime, 'content-type').some(value =>
    /^multipart\/report\b/i.test(value) || /^message\/(?:delivery-status|disposition-notification)\b/i.test(value)) ||
    mime.attachments.some(part => /^(?:message\/(?:delivery-status|disposition-notification))$/i.test(part.contentType));
  const automatic = deliveryReport || headers(mime, 'auto-submitted').some(value => !/^no(?:\s*;|$)/i.test(value)) ||
    headers(mime, 'precedence').some(value => /^(?:bulk|list|junk|auto_reply)(?:\s|;|$)/i.test(value)) ||
    headers(mime, 'return-path').includes('<>') ||
    ['x-autorespond', 'x-autoreply', 'x-auto-reply', 'x-failed-recipients', 'x-taskcup-notification'].some(key => headers(mime, key).length);
  return {
    text,
    // Preserve the email as plain text in Taskcup's Markdown editor. In particular,
    // untrusted mail text cannot create a Markdown image or a Taskcup mention.
    body: text.replace(/[\\\[\]<>`*_]/g, '\\$&'),
    from: from.length === 1 && headers(mime, 'from').length === 1 ? from[0]!.toLowerCase() : null,
    to: [...addresses(mime.to), ...addresses(mime.cc),
      ...['delivered-to', 'x-original-to', 'envelope-to'].flatMap(key => headers(mime, key).map(value => value.replace(/^<|>$/g, '')))],
    messageId: headers(mime, 'message-id').length <= 1 ? identifier(mime.messageId) : null,
    references: [...new Set([...replies, ...references.slice(-20).reverse()].flatMap(value => identifier(value) ?? []))].slice(0, 20),
    subject: clean(mime.subject ?? '').replace(/\s+/gu, ' ').trim(),
    authentication: headers(mime, 'authentication-results'),
    automatic,
    attachments: mime.attachments.map((item, index) => ({name: filename(item.filename, index), content: item.content})),
  };
}

export type ParsedMail = Awaited<ReturnType<typeof parseIncomingMail>>;
