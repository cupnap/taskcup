import { createRegionalFormatters, documentToHtml, documentToText, mailTemplatePlaceholder, notificationKinds, type MailTemplate, type NotificationKind, type RenderContext } from '@taskcup/shared';
import { clipDocument, type MailDocument } from './document';
import {escapeMailHtml as escape, mailHtmlRoot, mailSubject as singleLine, mailTranslator, type MailLanguage} from './messages';
import {notificationMailLabel} from './notification-messages';
import {mailLayoutParts} from './template-html';

export interface MailDetail {
  actor: string;
  kind: NotificationKind;
  worklog?: true;
  customEventName?: string;
  document?: MailDocument;
  url?: string;
  fields?: {field:string; name?:string; fieldKind?:string|null; before?:unknown; after:unknown}[];
}

export interface MailSummary {
  key?: string;
  link?: 'release';
  title: string;
  url: string;
  at: Date;
  counts: Partial<Record<NotificationKind, number>>;
  details?: MailDetail[];
  unavailable?: true;
}

export interface MailTemplateInput extends MailLanguage {
  zone: string;
  digest: boolean;
  summary?: boolean;
  groups: MailSummary[];
  preferencesUrl?: string;
  unsubscribeUrl?: string;
  test?: boolean;
  replyHint?: boolean;
  template?: MailTemplate;
}

const issueTitle = (group: Pick<MailSummary, 'key'|'title'>) => group.key ? '[' + group.key + '] ' + singleLine(group.title) : singleLine(group.title);

function excerpt(value: string, max: number) {
  const characters = Array.from(value);
  return characters.length > max
    ? {text:characters.slice(0,max).join('').trimEnd() + '…', truncated:true}
    : {text:value, truncated:false};
}

function webLink(value: string | undefined) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
  } catch { /* A missing or invalid link leaves the summary readable. */ }
}

const documentLimit = 650;

function documentBody({document, context}: MailDocument, localization: Pick<RenderContext, 'language' | 'formatDate' | 'panelLabel'>) {
  const options = {...context, ...localization, mail: true};
  const clipped = clipDocument(document, documentLimit, options);
  const text = documentToText(clipped.document, options);
  if (!text) return;
  return {text, html: documentToHtml(clipped.document, options), truncated: clipped.truncated};
}

const styles = `
  .mail-doc p { margin: 4px 0; }
  .mail-doc h1, .mail-doc h2, .mail-doc h3, .mail-doc h4, .mail-doc h5, .mail-doc h6 { margin: 10px 0 4px; font-size: 15px; line-height: 1.3; }
  .mail-doc h1 { font-size: 18px; }
  .mail-doc h2 { font-size: 16px; }
  .mail-doc ul, .mail-doc ol { margin: 4px 0; padding-left: 22px; }
  .mail-template-copy { white-space: pre-wrap; overflow-wrap: anywhere; }
  @media screen and (max-width: 480px) {
    .mail-gutter { padding: 12px !important; }
    .mail-padding { padding-left: 19px !important; padding-right: 19px !important; }
    h1.mail-heading { font-size: 24px !important; }
  }
  @media (prefers-color-scheme: dark) {
    .mail-bg, .mail-gutter { background: #15191d !important; color: #edf1f3 !important; }
    .mail-card { background: #1c2227 !important; border-color: #3a454d !important; }
    .mail-item, .mail-wordmark, .mail-footer, .mail-detail { border-color: #3a454d !important; }
    .mail-heading, .mail-copy { color: #edf1f3 !important; }
    .mail-muted { color: #adb8bf !important; }
    .mail-key, .mail-footer a, .mail-detail a { color: #a5e1ce !important; }
    .mail-link { background: #a5e1ce !important; color: #14392f !important; }
    .mail-doc .doc-color { color: inherit !important; }
    .mail-doc .doc-panel, .mail-doc .doc-panel .doc-color, .mail-doc .doc-status, .mail-doc .doc-code, .mail-doc code,
    .mail-doc .doc-mention, .mail-doc .doc-highlight, .mail-doc [style*="background-color"] { color: #182029 !important; }
    .mail-doc .doc-panel a, .mail-doc [style*="background-color"] a { color: #145b49 !important; }
    .mail-doc .doc-panel:not(.doc-palette-taskcup), .mail-doc .doc-panel:not(.doc-palette-taskcup) .doc-color,
    .mail-doc .doc-status:not(.doc-palette-taskcup) { color: #172b4d !important; }
    .mail-doc .doc-panel:not(.doc-palette-taskcup) a { color: #0747a6 !important; }
    .mail-doc blockquote { color: #adb8bf !important; border-color: #3a454d !important; }
    .mail-doc td, .mail-doc th { border-color: #3a454d !important; }
  }`;

export function renderMail(input: MailTemplateInput) {
  const {language, zone, groups, digest, summary, test, template} = input;
  const translate = mailTranslator(input);
  const keys = ['test', 'testBody', 'digest', 'summary', 'openIssue', 'openBoard', 'openRelease', 'reply',
    'preferences', 'readMore', 'openComment', 'removed', 'worklog'] as const;
  const t = Object.fromEntries(keys.map(key => [key, translate(key, key)])) as Record<(typeof keys)[number], string>;
  const heading = test ? t.test : digest || !groups.length ? t.digest : summary ? t.summary : issueTitle(groups[0]!);
  const first = digest || summary ? undefined : groups[0];
  const variables = new Map([['subject',heading], ['issueKey',first?.key ?? ''], ['issueTitle',first?.title ?? '']]);
  const expand = (source: string, content: string) => {
    return source.replace(mailTemplatePlaceholder, (_, name: string) => name === 'content' ? content : variables.get(name) ?? '');
  };
  const {date, dateOnly} = createRegionalFormatters(language, zone, input.regionalFormats);
  const number = new Intl.NumberFormat(language);
  const preferences = webLink(input.preferencesUrl);
  const reply = input.replyHint && !digest && !test && !!first && !first.unavailable;
  const list = new Intl.ListFormat(language);
  const changeLabel = (kind: NotificationKind) => translate('changes.' + kind, notificationMailLabel(language, kind));
  function formatValue(value: unknown, field: string) {
    if (value == null || value === '') return '—';
    if (typeof value === 'number' || (field === 'number' && typeof value === 'string' && Number.isFinite(Number(value))))
      return number.format(Number(value));
    if (Array.isArray(value)) return list.format(value.filter((entry): entry is string => typeof entry === 'string'));
    if (typeof value === 'string') {
      if (field === 'dueDate' || field === 'date') {
        const parsed = new Date(value + 'T00:00:00Z');
        if (!Number.isNaN(+parsed)) return dateOnly(parsed);
      }
      if (field === 'resolvedAt' || field === 'datetime') {
        const parsed = new Date(value);
        if (!Number.isNaN(+parsed)) return date(parsed);
      }
      return value;
    }
    return typeof value === 'object' && 'deleted' in value ? t.removed : '—';
  }
  const sections = groups.map(group => ({
    ...group, title: singleLine(group.title), url: webLink(group.unavailable ? undefined : group.url),
    time: date(group.at),
    details: (group.details ?? []).map(detail => {
      const body = detail.document && documentBody(detail.document, {
        language, formatDate: dateOnly, panelLabel: (type, fallback) => translate('panel.' + type, fallback),
      });
      const fields = detail.fields?.map(({field,name,fieldKind,before,after}) => {
        const display = formatValue(after,fieldKind ?? field);
        const attachments = field === 'attachmentsAdded' || field === 'attachmentsRemoved';
        const next = attachments ? {text:display, truncated:false} : excerpt(display,220);
        const previous = before === undefined ? null : excerpt(formatValue(before,fieldKind ?? field),220);
        return {name:name ?? translate('fields.' + field, field), text:previous ? previous.text + ' → ' + next.text : next.text,
          truncated:next.truncated || !!previous?.truncated};
      }) ?? [];
      const truncated = !!body && body.truncated || fields.some(field => field.truncated);
      return {
        heading: [detail.actor, detail.customEventName ?? (detail.worklog && detail.kind === 'updated' ? t.worklog : changeLabel(detail.kind))].filter(Boolean).join(' · '),
        body, fields,
        url: webLink(group.unavailable ? undefined : detail.url ?? (truncated ? group.url : undefined)),
        link: truncated ? t.readMore : t.openComment,
      };
    }),
    labels: notificationKinds.flatMap(kind => {
      const count = group.counts[kind];
      if (!count || (count === 1 && group.details?.some(detail => detail.kind === kind))) return [];
      const label = changeLabel(kind);
      return [translate('count.' + kind, '{label}{count, plural, =1 {} other { × #}}', {label, count})];
    }),
  }));

  const detailText = (detail: typeof sections[number]['details'][number]) => [
    detail.heading, ...(detail.body ? [detail.body.text] : []),
    ...detail.fields.map(field => field.name + ': ' + field.text),
    ...(detail.url ? [detail.link + ': ' + detail.url] : []),
  ].join('\n');
  const originalText = [
    heading,
    ...(test ? [t.testBody] : sections.map((group, index) => [
      ...(digest || summary || index > 0 ? [issueTitle(group)] : []), group.time, ...group.labels, ...group.details.map(detail => '\n' + detailText(detail)), ...(group.url ? [group.url] : []),
    ].join('\n'))),
    ...(reply ? [t.reply] : []),
    ...(preferences ? [t.preferences + ': ' + preferences] : []),
  ].join('\n\n');

  const markup = sections.map((group, index) => {
    const primary = !digest && !summary && index === 0;
    const tag = primary ? 'h1' : 'h2';
    const key = group.key ? '<div class="mail-key" style="color:#145b49;font-size:12px;font-weight:700;letter-spacing:.06em">' +
      escape(group.key) + '</div>' : '';
    const title = '<' + tag + ' class="mail-heading" style="margin:3px 0 5px;font-size:' + (primary ? '27' : '19') +
      'px;line-height:1.22;color:#182029;overflow-wrap:anywhere;word-break:break-word">' + escape(group.title) + '</' + tag + '>';
    const link = group.url ? '<p style="margin:16px 0 0"><a class="mail-link" href="' + escape(group.url) +
      '" style="display:inline-block;padding:8px 13px;border-radius:5px;background:#145b49;color:#fff;text-decoration:none;font-size:14px;font-weight:700">' +
      escape(group.link === 'release' ? t.openRelease : group.key ? t.openIssue : t.openBoard) + '</a></p>' : '';
    const details = group.details.map(detail => '<div class="mail-detail mail-copy" style="margin-top:13px;padding:10px 0 0;border-top:1px solid #dbe0e6;' +
      'color:#182029;font-size:14px;overflow-wrap:anywhere;word-break:break-word">' +
      '<strong>' + escape(detail.heading) + '</strong>' +
      (detail.body ? '<div class="mail-doc" style="margin:6px 0">' + detail.body.html + '</div>' : '') +
      detail.fields.map(field => '<div style="margin-top:3px"><span class="mail-muted" style="color:#5c6876">' +
        escape(field.name) + '</span> &nbsp; ' + escape(field.text) + '</div>').join('') +
      (detail.url ? '<div style="margin-top:6px"><a href="' + escape(detail.url) +
        '" style="color:#145b49">' + escape(detail.link) + '</a></div>' : '') + '</div>').join('');
    return '<tr><td class="mail-item mail-padding" style="padding:21px 28px;' +
      (index > 0 || digest || summary ? 'border-top:1px solid #dbe0e6' : '') + '">' +
      key + title + '<div class="mail-muted" style="color:#5c6876;font-size:13px">' + escape(group.time) + '</div>' +
      (group.labels.length ? '<ul class="mail-copy" style="margin:10px 0 0;padding-left:19px;color:#182029;font-size:14px;line-height:1.5">' +
        group.labels.map(label => '<li>' + escape(label) + '</li>').join('') + '</ul>' : '') + details + link + '</td></tr>';
  }).join('');

  const intro = test || digest || summary || !groups.length
    ? '<tr><td class="mail-padding" style="padding:21px 28px"><h1 class="mail-heading" style="margin:0;color:#182029;font-size:25px">' +
      escape(heading) + '</h1>' + (test ? '<p class="mail-copy" style="color:#182029;margin:8px 0 0">' + escape(t.testBody) + '</p>' : '') + '</td></tr>'
    : '';
  const footer = reply || preferences ? '<tr><td class="mail-footer mail-padding" style="border-top:1px solid #dbe0e6;padding:12px 28px">' +
    (reply ? '<p class="mail-copy" style="margin:0 0 6px;color:#5b6670;font-size:13px">' + escape(t.reply) + '</p>' : '') +
    (preferences ? '<a href="' + escape(preferences) + '" style="color:#145b49;font-size:13px">' + escape(t.preferences) + '</a>' : '') +
    '</td></tr>' : '';
  const content = intro + markup + footer;
  const layout = template && mailLayoutParts(template.html,variables);
  const layoutRow = (html: string) => html
    ? '<tr><td class="mail-template-copy mail-copy mail-padding" style="padding:12px 28px;color:#182029">' + html + '</td></tr>'
    : '';
  const rows = layout ? layoutRow(layout[0]) + content + layoutRow(layout[1]) : content;
  const html = mailHtmlRoot(language) + '<head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    '<title>Taskcup</title><style>' + styles + '</style></head>' +
    '<body class="mail-bg" style="margin:0;background:#f7f8fa;color:#182029;font:15px/1.45 Arial,sans-serif">' +
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>' +
    '<td class="mail-gutter" align="center" style="padding:32px 20px;background:#f7f8fa">' +
    '<table class="mail-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" ' +
    'style="max-width:620px;background:#fff;border:1px solid #dbe0e6;border-radius:9px;text-align:start">' +
    '<tr><td class="mail-wordmark mail-padding mail-heading" style="padding:13px 28px;border-bottom:1px solid #dbe0e6;' +
    'font-weight:700;color:#182029"><span class="mail-key" style="color:#145b49">●</span>&nbsp; Taskcup</td></tr>' +
    rows + '</table></td></tr></table></body></html>';
  const subject = template ? excerpt(singleLine(expand(template.subject,'')),500).text || heading : heading;
  return {subject, text:template ? expand(template.text, originalText) : originalText, html};
}
