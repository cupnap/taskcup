import type { ReactNode } from 'react';
import { editorHighlightPalette, editorTextPalette, mentionKey, safeHref, type DocInline, type DocMark } from '@taskcup/shared';
import { useText } from '../../../i18n';
import { Glyph } from '../icons';
import { linkAttributes } from '../links';
import { editorColorStyle } from '../palette';
import { useView } from './context';

function wrap(mark: DocMark, children: ReactNode, key: string): ReactNode {
  switch (mark.type) {
  case 'strong': return <strong key={key}>{children}</strong>;
  case 'em': return <em key={key}>{children}</em>;
  case 'underline': return <u key={key}>{children}</u>;
  case 'strike': return <s key={key}>{children}</s>;
  case 'code': return <code key={key} className="rt-inline-code">{children}</code>;
  case 'subsup': return mark.attrs.type === 'sup' ? <sup key={key}>{children}</sup> : <sub key={key}>{children}</sub>;
  case 'textColor':
    return <span key={key} className="rt-text-color" style={editorColorStyle(mark.attrs.color, editorTextPalette, '--rt-color')}>{children}</span>;
  case 'backgroundColor':
    return <span key={key} className="rt-highlight" style={editorColorStyle(mark.attrs.color, editorHighlightPalette, '--rt-color')}>{children}</span>;
  case 'link': {
    const href = safeHref(mark.attrs.href);
    return href ? <a key={key} href={href} {...linkAttributes}>{children}</a> : <span key={key}>{children}</span>;
  }
  }
}

function Inline({node, index}: {node: DocInline; index: number}) {
  const {t, dateOnly} = useText();
  const view = useView();
  switch (node.type) {
  case 'text':
    return (node.marks ?? []).reduceRight<ReactNode>((children, mark, depth) => wrap(mark, children, index + ':' + depth), node.text);
  case 'hardBreak': return <br />;
  case 'mention': {
    const name = view.mentionName(mentionKey(node.attrs));
    const team = node.attrs.kind === 'team';
    const label = t('issues.mention.label', {name: name ?? t(team ? 'issues.mention.unavailableTeam' : 'issues.mention.unavailable')});
    // A visible team opens its profile, as team mentions do in the plain-text view.
    if (team && name)
      return <a className="issue-mention rt-mention" data-kind="team" href={'/teams/' + encodeURIComponent(node.attrs.id)}>{label}</a>;
    return <span className="issue-mention rt-mention" data-kind={team ? 'team' : undefined} data-unavailable={name ? undefined : true}>
      {label}
    </span>;
  }
  case 'emoji': return <span className="rt-emoji" title={node.attrs.shortName}>{node.attrs.text ?? node.attrs.shortName}</span>;
  case 'date': {
    const date = new Date(Number(node.attrs.timestamp));
    return <time className="rt-date" dateTime={Number.isNaN(+date) ? undefined : date.toISOString().slice(0, 10)}>
      {dateOnly(date)}
    </time>;
  }
  case 'status': return <span className="rt-status" data-color={node.attrs.color} data-palette={node.attrs.palette}>{node.attrs.text}</span>;
  case 'mediaInline': {
    const file = view.media(node.attrs.id);
    if (!file) return <span className="rt-file" data-unavailable="true"><Glyph name="file" />{t('issues.editor.mediaUnavailable')}</span>;
    return <a className="rt-file" href={file.url} download={file.name} aria-label={t('issues.editor.openFile', {name: file.name})}>
      <Glyph name="file" /><span>{file.name}</span>
    </a>;
  }
  }
}

export function InlineContent({nodes}: {nodes?: DocInline[]}) {
  return <>{(nodes ?? []).map((node, index) => <Inline key={index} node={node} index={index} />)}</>;
}
